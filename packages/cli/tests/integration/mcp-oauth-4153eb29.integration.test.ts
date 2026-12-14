/**
 * Requirement 4153eb29 — `exocortex mcp --http` authorises every MCP request
 * with its own OAuth 2.1 server: discovery, dynamic client registration, PKCE
 * S256, login by passkey (WebAuthn) or TOTP, rotating refresh tokens,
 * revoke-all and a login journal.
 *
 * The whole HTTP mode runs for real: the OAuth router in front of the MCP
 * transport on a unix socket, the state in a temp directory. The wrapped CLI
 * is a PROCESS boundary, so a fake runner records its calls. The clock is
 * injected (TOTP steps, token and code lifetimes, attempt windows). Passkeys
 * are a software authenticator over `node:crypto` (P-256), producing the same
 * CBOR and signatures a platform authenticator does.
 *
 * Axis ids come first in every title (the mutant driver keys on them); each
 * axis guards one check, so each mutant reddens its own set of axes.
 */
import { mkdtempSync, rmSync, readFileSync, statSync, mkdirSync, symlinkSync, chmodSync, readdirSync, existsSync, writeFileSync } from "fs";
import { join } from "path";
import { createServer, request, type IncomingHttpHeaders } from "http";
import { connect, type AddressInfo } from "net";
import { spawnSync } from "child_process";
import { EventEmitter } from "events";
import { createHash, generateKeyPairSync, randomBytes, sign, type JsonWebKey } from "crypto";

import { McpServer } from "../../src/mcp/McpServer.js";
import { createMcpHttpHandler, listenOnSocket } from "../../src/mcp/httpTransport.js";
import {
  OAuthServer,
  createOAuthRouter,
  parsePublicUrl,
  CLAUDE_CALLBACK,
  AUTHORIZATION_TTL_MS,
  CODE_TTL_MS,
  MAX_FAILURES_PER_AUTHORIZATION,
  MAX_FORM_BYTES,
  MAX_TRACKED_FAILED_SIGN_INS,
} from "../../src/mcp/oauth/authServer.js";
import {
  AuthStore,
  acquireServerLock,
  ensureStateDir,
  ACCESS_TOKEN_TTL_MS,
  CLIENT_EVICTION_MIN_AGE_MS,
  MAX_LOCK_PATH_BYTES,
  REFRESH_REPLAY_MAX_PAIRS,
  REFRESH_REPLAY_WINDOW_MS,
  REFRESH_TOKEN_TTL_MS,
  ENROLMENT_TTL_MS,
  MAX_CLIENTS,
  MAX_JOURNAL_BYTES,
  STATE_FILES,
  TOTP_HOURLY_LIMIT,
  TOTP_HOURLY_WINDOW_MS,
  TOTP_LOCKOUT_FAILURES,
} from "../../src/mcp/oauth/authState.js";
import { base32Decode, hotp, totpStep } from "../../src/mcp/oauth/crypto.js";
import { listTokens, passkeyLink, revokeAll, totpEnrol, totpUnlock, type McpAuthIo } from "../../src/commands/mcp-auth.js";
import { startHttpMode } from "../../src/commands/mcp.js";

const REQ = "4153eb29-8cab-4a31-b516-0cc0b9e4727c";
void REQ;

const PUBLIC_URL = "https://mcp.example.test";
const RESOURCE = `${PUBLIC_URL}/mcp`;
const RP_ID = "mcp.example.test";
const METADATA_URL = `${PUBLIC_URL}/.well-known/oauth-protected-resource`;
const T0 = Date.parse("2026-12-13T12:00:10Z");
const LOOPBACK = "http://localhost:3118/callback";

let root: string;

beforeAll(() => {
  root = mkdtempSync(join("/tmp", "mo-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// ------------------------------------------------------------------ the stand

interface Stand {
  socket: string;
  dir: string;
  store: AuthStore;
  clock: { t: number };
  calls: string[][];
  io: McpAuthIo & { lines: string[] };
  errors: string[];
}

async function withStand<T>(fn: (s: Stand) => Promise<T>, options: { totp?: boolean; publicUrl?: string; dir?: string } = {}): Promise<T> {
  const base = mkdtempSync(join(root, "s-"));
  const dir = options.dir ?? ensureStateDir(join(base, "auth"));
  const clock = { t: T0 };
  const now = (): number => clock.t;
  const store = new AuthStore(dir, now);
  const errors: string[] = [];
  const oauth = new OAuthServer({ publicUrl: options.publicUrl ?? PUBLIC_URL, store, now, onError: (message) => void errors.push(message) });
  const calls: string[][] = [];
  const mcp = new McpServer({
    runCli: async (args) => {
      calls.push([...args]);
      return { stdout: "{}", stderr: "", exitCode: 0 };
    },
    version: "t",
    readOnly: { vault: base, log: () => undefined },
  });
  const socket = join(base, "s.sock");
  const listening = await listenOnSocket(createOAuthRouter(createMcpHttpHandler(mcp), oauth), socket);
  const lines: string[] = [];
  const io = { lines, out: (text: string) => void lines.push(text), err: () => undefined, now };
  if (options.totp !== false && options.dir === undefined) totpEnrol({ authState: dir }, io);
  try {
    return await fn({ socket, dir, store, clock, calls, io, errors });
  } finally {
    await new Promise<void>((done) => listening.close(() => done()));
  }
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function send(socket: string, method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolvePromise, reject) => {
    const req = request({ socketPath: socket, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const postJson = (s: Stand, path: string, value: unknown): Promise<Answer> =>
  send(s.socket, "POST", path, JSON.stringify(value), { "Content-Type": "application/json" });

const postForm = (s: Stand, path: string, params: Record<string, string>): Promise<Answer> =>
  send(s.socket, "POST", path, new URLSearchParams(params).toString(), { "Content-Type": "application/x-www-form-urlencoded" });

const rpc = (id: number, method: string, params?: unknown): string => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const TOOL_CALL = rpc(1, "tools/call", { name: "search", arguments: { text: "a" } });

function mcpCall(s: Stand, token: string | null, body = TOOL_CALL): Promise<Answer> {
  return send(s.socket, "POST", "/mcp", body, token === null ? { "Content-Type": "application/json" } : { "Content-Type": "application/json", Authorization: `Bearer ${token}` });
}

const json = (answer: Answer): Record<string, unknown> => JSON.parse(answer.body) as Record<string, unknown>;

// ------------------------------------------------------------------ OAuth flow helpers

async function register(s: Stand, uris: string[] = [CLAUDE_CALLBACK], extra: Record<string, unknown> = {}): Promise<string> {
  const answer = await postJson(s, "/register", { redirect_uris: uris, client_name: "Test client", ...extra });
  expect(answer.status).toBe(201);
  return String(json(answer).client_id);
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorize(
  s: Stand,
  clientId: string,
  options: { redirect?: string; challenge?: string | null; method?: string | null; state?: string | null; resource?: string | null; responseType?: string } = {},
): Promise<Answer> {
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: options.redirect ?? CLAUDE_CALLBACK, response_type: options.responseType ?? "code" });
  const challenge = options.challenge === undefined ? pkce().challenge : options.challenge;
  if (challenge !== null) params.set("code_challenge", challenge);
  const method = options.method === undefined ? "S256" : options.method;
  if (method !== null) params.set("code_challenge_method", method);
  const state = options.state === undefined ? "st-1" : options.state;
  if (state !== null) params.set("state", state);
  const resource = options.resource === undefined ? RESOURCE : options.resource;
  if (resource !== null) params.set("resource", resource);
  return send(s.socket, "GET", `/authorize?${params.toString()}`);
}

function txnOf(page: Answer): string {
  const match = /name="txn" value="([^"]+)"/.exec(page.body);
  if (match === null) throw new Error(`no login form in: ${page.status} ${page.body.slice(0, 200)}`);
  return match[1];
}

function cfgOf(page: Answer): { txn: string; challenge: string; rpId: string; ids: string[] } {
  const match = /const cfg=(\{.*?\});/.exec(page.body);
  if (match === null) throw new Error("no passkey config in the page");
  return JSON.parse(match[1]) as { txn: string; challenge: string; rpId: string; ids: string[] };
}

function totpSecret(s: Stand): Buffer {
  return base32Decode((JSON.parse(readFileSync(join(s.dir, STATE_FILES.totp), "utf8")) as { secret: string }).secret);
}

function totp(s: Stand, deltaSteps = 0): string {
  return hotp(totpSecret(s), totpStep(s.clock.t) + deltaSteps);
}

function loginTotp(s: Stand, txn: string, code: string): Promise<Answer> {
  return postForm(s, "/authorize/totp", { txn, code });
}

function codeOf(answer: Answer): { code: string; state: string | null; location: URL } {
  const location = new URL(String(answer.headers.location));
  return { code: location.searchParams.get("code") ?? "", state: location.searchParams.get("state"), location };
}

/** A fresh authorisation code via TOTP; the clock moves one step first so codes are never replayed. */
async function codeFor(s: Stand, clientId: string, redirect = CLAUDE_CALLBACK): Promise<{ code: string; verifier: string }> {
  s.clock.t += 30_000;
  const { verifier, challenge } = pkce();
  const page = await authorize(s, clientId, { redirect, challenge });
  const answer = await loginTotp(s, txnOf(page), totp(s));
  expect(answer.status).toBe(302);
  return { code: codeOf(answer).code, verifier };
}

function exchange(s: Stand, params: { code: string; verifier: string; clientId: string; redirect?: string }, extra: Record<string, string> = {}): Promise<Answer> {
  return postForm(s, "/token", {
    grant_type: "authorization_code",
    code: params.code,
    code_verifier: params.verifier,
    client_id: params.clientId,
    redirect_uri: params.redirect ?? CLAUDE_CALLBACK,
    resource: RESOURCE,
    ...extra,
  });
}

interface Tokens {
  access: string;
  refresh: string;
  clientId: string;
}

async function tokensFor(s: Stand, clientId?: string): Promise<Tokens> {
  const client = clientId ?? (await register(s));
  const { code, verifier } = await codeFor(s, client);
  const answer = await exchange(s, { code, verifier, clientId: client });
  expect(answer.status).toBe(200);
  const body = json(answer);
  return { access: String(body.access_token), refresh: String(body.refresh_token), clientId: client };
}

function refreshGrant(s: Stand, refresh: string, clientId: string, extra: Record<string, string> = {}): Promise<Answer> {
  return postForm(s, "/token", { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId, ...extra });
}

// ------------------------------------------------------------------ a software authenticator

function cbor(value: unknown): Buffer {
  const head = (major: number, length: number): Buffer => {
    if (length < 24) return Buffer.from([(major << 5) | length]);
    if (length < 256) return Buffer.from([(major << 5) | 24, length]);
    const out = Buffer.alloc(3);
    out[0] = (major << 5) | 25;
    out.writeUInt16BE(length, 1);
    return out;
  };
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value as Record<string, unknown>);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([key, item]) => [cbor(key), cbor(item)])]);
}

interface CeremonyOptions {
  origin?: string;
  rpId?: string;
  flags?: number;
  type?: string;
  crossOrigin?: boolean;
  count?: number;
  alg?: number;
  badSignature?: boolean;
  challenge?: string;
}

class Authenticator {
  private readonly keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  readonly id = randomBytes(16);
  count = 0;

  constructor(private readonly counting = true) {}

  private clientData(type: string, challenge: string, options: CeremonyOptions): Buffer {
    return Buffer.from(
      JSON.stringify({ type: options.type ?? type, challenge: options.challenge ?? challenge, origin: options.origin ?? PUBLIC_URL, crossOrigin: options.crossOrigin ?? false }),
    );
  }

  attestation(challenge: string, options: CeremonyOptions = {}): { clientDataJSON: string; attestationObject: string } {
    const jwk = this.keys.publicKey.export({ format: "jwk" }) as JsonWebKey;
    const cose = cbor(
      new Map<number, unknown>([
        [1, 2],
        [3, options.alg ?? -7],
        [-1, 1],
        [-2, Buffer.from(String(jwk.x), "base64url")],
        [-3, Buffer.from(String(jwk.y), "base64url")],
      ]),
    );
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.id.length);
    const authData = Buffer.concat([
      createHash("sha256").update(options.rpId ?? RP_ID).digest(),
      Buffer.from([options.flags ?? 0x45]),
      Buffer.alloc(4),
      Buffer.alloc(16),
      idLength,
      this.id,
      cose,
    ]);
    return {
      clientDataJSON: this.clientData("webauthn.create", challenge, options).toString("base64url"),
      attestationObject: cbor({ fmt: "none", attStmt: new Map(), authData }).toString("base64url"),
    };
  }

  assertion(challenge: string, options: CeremonyOptions = {}): { id: string; clientDataJSON: string; authenticatorData: string; signature: string } {
    if (this.counting && options.count === undefined) this.count += 1;
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(options.count ?? (this.counting ? this.count : 0));
    const authData = Buffer.concat([createHash("sha256").update(options.rpId ?? RP_ID).digest(), Buffer.from([options.flags ?? 0x05]), counter]);
    const clientData = this.clientData("webauthn.get", challenge, options);
    const signed = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
    const signature = sign("sha256", options.badSignature === true ? Buffer.concat([signed, Buffer.from([1])]) : signed, this.keys.privateKey);
    return {
      id: this.id.toString("base64url"),
      clientDataJSON: clientData.toString("base64url"),
      authenticatorData: authData.toString("base64url"),
      signature: signature.toString("base64url"),
    };
  }
}

function enrolmentToken(s: Stand): string {
  s.io.lines.length = 0;
  passkeyLink({ authState: s.dir, publicUrl: PUBLIC_URL }, s.io);
  const match = /\/enrol#t=([A-Za-z0-9_-]+)/.exec(s.io.lines.join(""));
  if (match === null) throw new Error(`no enrolment link in: ${s.io.lines.join("")}`);
  return match[1];
}

async function enrol(s: Stand, authenticator: Authenticator, options: CeremonyOptions = {}, token?: string): Promise<Answer> {
  const t = token ?? enrolmentToken(s);
  const optionsAnswer = await postJson(s, "/enrol/options", { t });
  if (optionsAnswer.status !== 200) return optionsAnswer;
  const challenge = String(json(optionsAnswer).challenge);
  return postJson(s, "/enrol", { t, ...authenticator.attestation(challenge, options) });
}

async function passkeyLogin(s: Stand, authenticator: Authenticator, clientId: string, options: CeremonyOptions = {}): Promise<Answer> {
  const page = await authorize(s, clientId);
  const cfg = cfgOf(page);
  return postJson(s, "/authorize/passkey", { txn: cfg.txn, ...authenticator.assertion(cfg.challenge, options) });
}

function journal(s: Stand, name: string = STATE_FILES.journal): Array<Record<string, unknown>> {
  const path = join(s.dir, name);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// ================================================================== the protected resource

describe("mcp --http OAuth — /mcp refuses requests without a valid token", () => {
  it(`O1 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a request with no token is 401 naming the protected-resource metadata and runs nothing`, async () => {
    await withStand(async (s) => {
      for (const body of [rpc(1, "tools/list"), TOOL_CALL]) {
        const answer = await mcpCall(s, null, body);
        expect(answer.status).toBe(401);
        expect(answer.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${METADATA_URL}"`);
      }
      expect(s.calls).toHaveLength(0);
    });
  });

  it(`O2 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an unknown token is 401 invalid_token, also with a broken body, and runs nothing`, async () => {
    await withStand(async (s) => {
      for (const body of [rpc(1, "tools/list"), TOOL_CALL, "{broken"]) {
        const answer = await mcpCall(s, "made-up-token", body);
        expect(answer.status).toBe(401);
        expect(answer.headers["www-authenticate"]).toBe(`Bearer error="invalid_token", resource_metadata="${METADATA_URL}"`);
      }
      expect(s.calls).toHaveLength(0);
    });
  });

  it(`O3 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an access token works until it expires after 15 minutes`, async () => {
    await withStand(async (s) => {
      const issued = s.store.issueTokens("c", RESOURCE);
      s.clock.t += ACCESS_TOKEN_TTL_MS - 1;
      expect((await mcpCall(s, issued.accessToken)).status).toBe(200);
      s.clock.t += 1;
      expect((await mcpCall(s, issued.accessToken)).status).toBe(401);
      expect(s.calls).toHaveLength(1);
    });
  });

  it(`O4 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a token issued for another resource is 401`, async () => {
    await withStand(async (s) => {
      const other = s.store.issueTokens("c", "https://other.example.test/mcp");
      expect((await mcpCall(s, other.accessToken)).status).toBe(401);
      expect(s.calls).toHaveLength(0);
    });
  });

  it(`O5 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the 401 comes before the body is read: the client has not finished sending`, async () => {
    await withStand(async (s) => {
      const status = await new Promise<number>((done, fail) => {
        const req = request(
          { socketPath: s.socket, path: "/mcp", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": "100000", Authorization: "Bearer wrong" } },
          (res) => {
            done(res.statusCode ?? 0);
            res.resume();
          },
        );
        req.on("error", () => undefined);
        req.write('{"jsonrpc":"2.0",');
        setTimeout(() => fail(new Error("no answer before the body ended")), 3000);
      });
      expect(status).toBe(401);
      expect(s.calls).toHaveLength(0);
    });
  });

  it(`O6 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c only the exact path /mcp is the MCP endpoint; other paths are 404 even with a valid token`, async () => {
    await withStand(async (s) => {
      const { accessToken } = s.store.issueTokens("c", RESOURCE);
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` };
      for (const path of ["/", "/mcp/", "/mcpx", "/MCP", "/api/mcp", "/.well-known/x"]) {
        expect((await send(s.socket, "POST", path, TOOL_CALL, headers)).status).toBe(404);
      }
      expect((await send(s.socket, "POST", "/mcp?x=1", TOOL_CALL, headers)).status).toBe(200);
      expect(s.calls).toHaveLength(1);
    });
  });
});

// ================================================================== discovery

describe("mcp --http OAuth — discovery documents", () => {
  it(`O7 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the protected-resource metadata names <public-url>/mcp and this server as its only authorization server`, async () => {
    await withStand(async (s) => {
      const doc = json(await send(s.socket, "GET", "/.well-known/oauth-protected-resource"));
      expect(doc.resource).toBe(RESOURCE);
      expect(doc.authorization_servers).toEqual([PUBLIC_URL]);
    });
  });

  it(`O8 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the same metadata is served at the path the connector tries first (/mcp suffix)`, async () => {
    await withStand(async (s) => {
      const answer = await send(s.socket, "GET", "/.well-known/oauth-protected-resource/mcp");
      expect(answer.status).toBe(200);
      expect(json(answer).resource).toBe(RESOURCE);
      expect(json(answer).authorization_servers).toEqual([PUBLIC_URL]);
    });
  });

  it(`O9 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the authorization-server metadata advertise S256, none, both grants and the registration endpoint`, async () => {
    await withStand(async (s) => {
      const doc = json(await send(s.socket, "GET", "/.well-known/oauth-authorization-server"));
      expect(doc.issuer).toBe(PUBLIC_URL);
      expect(doc.authorization_endpoint).toBe(`${PUBLIC_URL}/authorize`);
      expect(doc.token_endpoint).toBe(`${PUBLIC_URL}/token`);
      expect(doc.registration_endpoint).toBe(`${PUBLIC_URL}/register`);
      expect(doc.code_challenge_methods_supported).toEqual(["S256"]);
      expect(doc.token_endpoint_auth_methods_supported).toEqual(["none"]);
      expect(doc.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    });
  });
});

// ================================================================== registration

async function refusedRegistration(s: Stand, uris: string[]): Promise<boolean> {
  const answer = await postJson(s, "/register", { redirect_uris: uris });
  return answer.status === 400 && json(answer).error === "invalid_redirect_uri";
}

describe("mcp --http OAuth — only Claude's callback and loopback clients can register", () => {
  it(`O10 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c Claude's callback and http loopback on any port register as public clients`, async () => {
    await withStand(async (s) => {
      for (const uri of [CLAUDE_CALLBACK, "http://localhost:3118/callback", "http://127.0.0.1:51000/cb", "http://localhost/callback"]) {
        const answer = await postJson(s, "/register", { redirect_uris: [uri], token_endpoint_auth_method: "client_secret_basic", client_name: "x" });
        expect(answer.status).toBe(201);
        const body = json(answer);
        expect(typeof body.client_id).toBe("string");
        expect(body.token_endpoint_auth_method).toBe("none");
        expect(body.client_secret).toBeUndefined();
        expect(body.redirect_uris).toEqual([uri]);
      }
    });
  });

  it(`O11 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a redirect URI on any other host is refused`, async () => {
    await withStand(async (s) => {
      for (const uri of ["https://evil.example/cb", "http://example.com/cb", "http://localhost.evil.example/cb", "http://127.0.0.2/cb", "http://[::1]:3000/cb"]) {
        expect(await refusedRegistration(s, [uri])).toBe(true);
      }
    });
  });

  it(`O12 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a loopback redirect URI with another scheme than http is refused`, async () => {
    await withStand(async (s) => {
      for (const uri of ["https://localhost/cb", "ftp://localhost/cb", "https://127.0.0.1:8443/cb"]) {
        expect(await refusedRegistration(s, [uri])).toBe(true);
      }
    });
  });

  it(`O13 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a loopback redirect URI with credentials is refused`, async () => {
    await withStand(async (s) => {
      for (const uri of ["http://user:pw@localhost/cb", "http://user@127.0.0.1/cb"]) {
        expect(await refusedRegistration(s, [uri])).toBe(true);
      }
    });
  });

  it(`O13b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a loopback redirect URI with a fragment, even an empty one, is refused`, async () => {
    await withStand(async (s) => {
      for (const uri of ["http://localhost/cb#frag", "http://localhost/cb#", "http://127.0.0.1:3000/cb#x"]) {
        expect(await refusedRegistration(s, [uri])).toBe(true);
      }
    });
  });

  it(`O14 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c only the exact Claude callback is accepted on claude.ai`, async () => {
    await withStand(async (s) => {
      for (const uri of [`${CLAUDE_CALLBACK}/x`, `${CLAUDE_CALLBACK}?x=1`, "https://claude.ai/other", "https://claude.ai.evil.example/api/mcp/auth_callback"]) {
        expect(await refusedRegistration(s, [uri])).toBe(true);
      }
    });
  });

  it(`O15 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c one bad URI in the list refuses the whole registration`, async () => {
    await withStand(async (s) => {
      expect(await refusedRegistration(s, [CLAUDE_CALLBACK, "https://evil.example/cb"])).toBe(true);
      expect(await refusedRegistration(s, ["https://evil.example/cb", LOOPBACK])).toBe(true);
    });
  });

  it(`O16 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the number of registered clients stays capped: a registration at the cap replaces an idle client`, async () => {
    await withStand(async (s) => {
      for (let i = 0; i < MAX_CLIENTS; i++) await register(s);
      s.clock.t += CLIENT_EVICTION_MIN_AGE_MS;
      expect((await postJson(s, "/register", { redirect_uris: [CLAUDE_CALLBACK] })).status).toBe(201);
      const stored = JSON.parse(readFileSync(join(s.dir, STATE_FILES.clients), "utf8")) as { clients: Record<string, unknown> };
      expect(Object.keys(stored.clients)).toHaveLength(MAX_CLIENTS);
    });
  });

  it(`O16b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c at the cap the oldest idle client gives way; a client with tokens is kept`, async () => {
    await withStand(async (s) => {
      const owner = await tokensFor(s);
      s.clock.t += 1;
      const idle = await register(s);
      for (let i = 2; i < MAX_CLIENTS; i++) {
        s.clock.t += 1;
        await register(s);
      }
      s.clock.t += CLIENT_EVICTION_MIN_AGE_MS;
      await register(s);
      expect(s.store.getClient(owner.clientId)).toBeDefined();
      expect(s.store.getClient(idle)).toBeUndefined();
    });
  });

  it(`O16c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a client younger than an hour is never pushed out: at a cap of young clients registration is refused`, async () => {
    await withStand(async (s) => {
      const first = await register(s);
      for (let i = 1; i < MAX_CLIENTS; i++) await register(s);
      s.clock.t += CLIENT_EVICTION_MIN_AGE_MS - 1;
      const answer = await postJson(s, "/register", { redirect_uris: [CLAUDE_CALLBACK] });
      expect(answer.status).toBe(400);
      expect(json(answer).error).toBe("invalid_client_metadata");
      expect(s.store.getClient(first)).toBeDefined();
    });
  });
});

// ================================================================== authorisation request

describe("mcp --http OAuth — the authorization request", () => {
  it(`O17 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an unknown client or an unregistered redirect URI gets an error page and no redirect`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s, [LOOPBACK]);
      for (const answer of [await authorize(s, "no-such-client"), await authorize(s, clientId, { redirect: "https://evil.example/cb" }), await authorize(s, clientId, { redirect: CLAUDE_CALLBACK })]) {
        expect(answer.status).toBe(400);
        expect(answer.headers.location).toBeUndefined();
        expect(answer.body).not.toContain('name="txn"');
      }
    });
  });

  it(`O18 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a loopback redirect URI matches the registered one on any port`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s, [LOOPBACK]);
      const page = await authorize(s, clientId, { redirect: "http://localhost:51234/callback" });
      expect(page.status).toBe(200);
      expect(txnOf(page)).not.toBe("");
    });
  });

  it(`O19 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a loopback redirect URI with another path or host is not a match`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s, [LOOPBACK]);
      for (const redirect of ["http://localhost:3118/other", "http://127.0.0.1:3118/callback"]) {
        const answer = await authorize(s, clientId, { redirect });
        expect(answer.status).toBe(400);
        expect(answer.headers.location).toBeUndefined();
      }
    });
  });

  it(`O20 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a request without a PKCE S256 challenge is sent back with invalid_request and no login`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      for (const options of [{ challenge: null }, { method: "plain" }, { method: null }, { challenge: "short" }]) {
        const answer = await authorize(s, clientId, options);
        expect(answer.status).toBe(302);
        expect(codeOf(answer).location.searchParams.get("error")).toBe("invalid_request");
        expect(codeOf(answer).state).toBe("st-1");
      }
    });
  });

  it(`O21 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a response type other than code is sent back with unsupported_response_type`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const answer = await authorize(s, clientId, { responseType: "token" });
      expect(answer.status).toBe(302);
      expect(codeOf(answer).location.searchParams.get("error")).toBe("unsupported_response_type");
    });
  });

  it(`O22 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a resource other than this one is invalid_target; this one or none opens the login`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const other = await authorize(s, clientId, { resource: "https://other.example.test/mcp" });
      expect(other.status).toBe(302);
      expect(codeOf(other).location.searchParams.get("error")).toBe("invalid_target");
      expect((await authorize(s, clientId, { resource: RESOURCE })).status).toBe(200);
      expect((await authorize(s, clientId, { resource: null })).status).toBe(200);
    });
  });
});

// ================================================================== TOTP login

describe("mcp --http OAuth — login by TOTP", () => {
  it(`O23 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a valid code redirects to the registered URI with a code and the state`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const page = await authorize(s, clientId, { state: "xyz 1" });
      const answer = await loginTotp(s, txnOf(page), totp(s));
      expect(answer.status).toBe(302);
      const { code, state, location } = codeOf(answer);
      expect(`${location.origin}${location.pathname}`).toBe(CLAUDE_CALLBACK);
      expect(code.length).toBeGreaterThan(20);
      expect(state).toBe("xyz 1");
    });
  });

  it(`O24 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a wrong code gets no code`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const right = totp(s);
      const wrong = right === "000000" ? "111111" : "000000";
      const answer = await loginTotp(s, txnOf(await authorize(s, clientId)), wrong);
      expect(answer.status).toBe(401);
      expect(answer.headers.location).toBeUndefined();
    });
  });

  it(`O25 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a used code (and an older one) is not accepted again`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const code = totp(s);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), code)).status).toBe(302);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), code)).status).toBe(401);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s, -1))).status).toBe(401);
    });
  });

  it(`O26 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a code of the previous or the next 30-second step is accepted`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s, -1))).status).toBe(302);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s, 1))).status).toBe(302);
    });
  });

  it(`O27 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a code two steps away is refused`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const txn = txnOf(await authorize(s, clientId));
      expect((await loginTotp(s, txn, totp(s, -2))).status).toBe(401);
      expect((await loginTotp(s, txn, totp(s, 2))).status).toBe(401);
    });
  });

  it(`O28 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c five failures drop the authorization: the right code afterwards gets nothing`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const txn = txnOf(await authorize(s, clientId));
      const wrong = totp(s) === "000000" ? "111111" : "000000";
      for (let i = 1; i < MAX_FAILURES_PER_AUTHORIZATION; i++) expect((await loginTotp(s, txn, wrong)).status).toBe(401);
      expect((await loginTotp(s, txn, wrong)).status).toBe(429);
      const after = await loginTotp(s, txn, totp(s));
      expect(after.status).toBe(400);
      expect(after.headers.location).toBeUndefined();
    });
  });

  it(`O29 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c failures across authorizations are capped globally: then even the right code is refused`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const wrong = totp(s) === "000000" ? "111111" : "000000";
      let failed = 0;
      while (failed < TOTP_HOURLY_LIMIT) {
        const txn = txnOf(await authorize(s, clientId));
        for (let i = 0; i < 4 && failed < TOTP_HOURLY_LIMIT; i++, failed++) expect((await loginTotp(s, txn, wrong)).status).toBe(401);
      }
      const answer = await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s));
      expect(answer.status).toBe(429);
      expect(answer.headers.location).toBeUndefined();
      expect(journal(s, STATE_FILES.journalNoise).some((entry) => entry.event === "login" && entry.outcome === "limited")).toBe(true);
    });
  });

  it(`O29b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a passkey login still works while TOTP is cut off globally`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      const wrong = totp(s) === "000000" ? "111111" : "000000";
      for (let n = 0; n < TOTP_HOURLY_LIMIT; n += 2) {
        const txn = txnOf(await authorize(s, clientId));
        await loginTotp(s, txn, wrong);
        await loginTotp(s, txn, wrong);
      }
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(429);
      expect((await passkeyLogin(s, authenticator, clientId)).status).toBe(200);
    });
  });

  it(`O29c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c failed passkey logins do not count towards the global TOTP cut-off`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      for (let n = 0; n < TOTP_HOURLY_LIMIT; n++) {
        expect((await passkeyLogin(s, authenticator, clientId, { badSignature: true })).status).toBe(401);
      }
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(302);
    });
  });

  it(`O30 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the global cut-off is lifted when the failures leave the window`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const wrong = totp(s) === "000000" ? "111111" : "000000";
      for (let n = 0; n < TOTP_HOURLY_LIMIT; n += 2) {
        const txn = txnOf(await authorize(s, clientId));
        await loginTotp(s, txn, wrong);
        await loginTotp(s, txn, wrong);
      }
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(429);
      s.clock.t += TOTP_HOURLY_WINDOW_MS + 30_000;
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(302);
    });
  });
});

// ================================================================== passkey login

describe("mcp --http OAuth — login by passkey", () => {
  it(`O31 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an enrolled passkey with user verification gets a code; the signature counter is stored`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      const answer = await passkeyLogin(s, authenticator, clientId);
      expect(answer.status).toBe(200);
      const redirect = new URL(String(json(answer).redirect));
      expect(`${redirect.origin}${redirect.pathname}`).toBe(CLAUDE_CALLBACK);
      expect(redirect.searchParams.get("code")?.length).toBeGreaterThan(20);
      expect(redirect.searchParams.get("state")).toBe("st-1");
      expect(s.store.listPasskeys()[0].signCount).toBe(1);
    });
  });

  it(`O32 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an assertion or a registration for another origin is refused`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, new Authenticator(), { origin: "https://evil.example" })).status).toBe(400);
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      expect((await passkeyLogin(s, authenticator, clientId, { origin: "https://evil.example" })).status).toBe(401);
      expect((await passkeyLogin(s, authenticator, clientId, { origin: "http://mcp.example.test" })).status).toBe(401);
    });
  });

  it(`O33 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an assertion over another challenge is refused`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      expect((await passkeyLogin(s, authenticator, clientId, { challenge: randomBytes(32).toString("base64url") })).status).toBe(401);
    });
  });

  it(`O34 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c user verification is required to enrol and to log in`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, new Authenticator(), { flags: 0x41 })).status).toBe(400);
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      expect((await passkeyLogin(s, authenticator, clientId, { flags: 0x01 })).status).toBe(401);
    });
  });

  it(`O35 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an assertion for another relying party is refused`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      expect((await passkeyLogin(s, authenticator, clientId, { rpId: "evil.example" })).status).toBe(401);
    });
  });

  it(`O36 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an assertion with a wrong signature or by an unknown passkey is refused`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      expect((await passkeyLogin(s, authenticator, clientId, { badSignature: true })).status).toBe(401);
      expect((await passkeyLogin(s, new Authenticator(), clientId)).status).toBe(401);
    });
  });

  it(`O37 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a registration response is not accepted as a login`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      expect((await passkeyLogin(s, authenticator, clientId, { type: "webauthn.create" })).status).toBe(401);
    });
  });

  it(`O38 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an assertion made in a cross-origin frame is refused`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      expect((await passkeyLogin(s, authenticator, clientId, { crossOrigin: true })).status).toBe(401);
    });
  });

  it(`O39 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a signature counter that does not grow is refused (cloned authenticator)`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      expect((await passkeyLogin(s, authenticator, clientId, { count: 3 })).status).toBe(200);
      expect((await passkeyLogin(s, authenticator, clientId, { count: 3 })).status).toBe(401);
      expect((await passkeyLogin(s, authenticator, clientId, { count: 2 })).status).toBe(401);
    });
  });

  it(`O39b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an authenticator that keeps no counter (zero on both sides) logs in repeatedly`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator(false);
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      expect((await passkeyLogin(s, authenticator, clientId)).status).toBe(200);
      expect((await passkeyLogin(s, authenticator, clientId)).status).toBe(200);
    });
  });

  it(`O40 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an assertion without user presence is refused`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      expect((await passkeyLogin(s, authenticator, clientId, { flags: 0x04 })).status).toBe(401);
    });
  });
});

// ================================================================== passkey enrolment

describe("mcp --http OAuth — passkey enrolment only through a one-time link from the CLI", () => {
  it(`O41 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an enrolment link works once`, async () => {
    await withStand(async (s) => {
      const t = enrolmentToken(s);
      expect((await enrol(s, new Authenticator(), {}, t)).status).toBe(200);
      expect((await postJson(s, "/enrol/options", { t })).status).toBe(403);
      expect((await enrol(s, new Authenticator(), {}, t)).status).toBe(403);
      expect(s.store.listPasskeys()).toHaveLength(1);
    });
  });

  it(`O41b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the spent link is recorded by its hash, never by the token`, async () => {
    await withStand(async (s) => {
      const t = enrolmentToken(s);
      expect((await enrol(s, new Authenticator(), {}, t)).status).toBe(200);
      const used = readFileSync(join(s.dir, STATE_FILES.enrolmentUsed), "utf8");
      expect(used).toContain(createHash("sha256").update(t).digest("hex"));
      expect(used).not.toContain(t);
    });
  });

  it(`O42 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an enrolment link expires after 10 minutes`, async () => {
    await withStand(async (s) => {
      const t = enrolmentToken(s);
      s.clock.t += ENROLMENT_TTL_MS - 1;
      expect((await postJson(s, "/enrol/options", { t })).status).toBe(200);
      s.clock.t += 1;
      expect((await postJson(s, "/enrol/options", { t })).status).toBe(403);
      expect((await enrol(s, new Authenticator(), {}, t)).status).toBe(403);
    });
  });

  it(`O43 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c without the link's token there is no enrolment`, async () => {
    await withStand(async (s) => {
      enrolmentToken(s);
      expect((await postJson(s, "/enrol/options", { t: randomBytes(32).toString("base64url") })).status).toBe(403);
      expect((await postJson(s, "/enrol/options", {})).status).toBe(403);
      expect((await enrol(s, new Authenticator(), {}, randomBytes(32).toString("base64url"))).status).toBe(403);
      expect(s.store.listPasskeys()).toHaveLength(0);
    });
  });

  it(`O44 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c only ES256 passkeys are enrolled`, async () => {
    await withStand(async (s) => {
      const t = enrolmentToken(s);
      expect((await enrol(s, new Authenticator(), { alg: -35 }, t)).status).toBe(400);
      expect(s.store.listPasskeys()).toHaveLength(0);
    });
  });
});

// ================================================================== token endpoint: code exchange

describe("mcp --http OAuth — token exchange", () => {
  it(`O45 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the code with the matching PKCE verifier, client, redirect URI and resource gets an access and a refresh token`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId);
      const answer = await exchange(s, { code, verifier, clientId });
      expect(answer.status).toBe(200);
      expect(answer.headers["cache-control"]).toBe("no-store");
      const body = json(answer);
      expect(body.token_type).toBe("Bearer");
      expect(body.expires_in).toBe(ACCESS_TOKEN_TTL_MS / 1000);
      expect(typeof body.refresh_token).toBe("string");
      expect((await mcpCall(s, String(body.access_token))).status).toBe(200);
      expect(s.calls).toHaveLength(1);
    });
  });

  it(`O46 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a code cannot be used again`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId);
      expect((await exchange(s, { code, verifier, clientId })).status).toBe(200);
      const again = await exchange(s, { code, verifier, clientId });
      expect(again.status).toBe(400);
      expect(json(again).error).toBe("invalid_grant");
    });
  });

  it(`O47 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a code used again revokes the tokens it bought`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId);
      const first = json(await exchange(s, { code, verifier, clientId }));
      await exchange(s, { code, verifier, clientId });
      expect((await mcpCall(s, String(first.access_token))).status).toBe(401);
    });
  });

  it(`O48 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a wrong PKCE verifier is invalid_grant`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code } = await codeFor(s, clientId);
      const answer = await exchange(s, { code, verifier: pkce().verifier, clientId });
      expect(answer.status).toBe(400);
      expect(json(answer).error).toBe("invalid_grant");
    });
  });

  it(`O49 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a redirect URI other than the one of the request is invalid_grant`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s, [LOOPBACK]);
      const { code, verifier } = await codeFor(s, clientId, LOOPBACK);
      const answer = await exchange(s, { code, verifier, clientId, redirect: "http://localhost:9999/callback" });
      expect(json(answer).error).toBe("invalid_grant");
    });
  });

  it(`O50 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c another client is invalid_grant`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const other = await register(s);
      const { code, verifier } = await codeFor(s, clientId);
      expect(json(await exchange(s, { code, verifier, clientId: other })).error).toBe("invalid_grant");
    });
  });

  it(`O51 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a code is valid for five minutes`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId);
      s.clock.t += CODE_TTL_MS;
      expect(json(await exchange(s, { code, verifier, clientId })).error).toBe("invalid_grant");
    });
  });

  it(`O52 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a resource other than this one is invalid_target`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId);
      expect(json(await exchange(s, { code, verifier, clientId }, { resource: "https://other.example.test/mcp" })).error).toBe("invalid_target");
    });
  });

  it(`O53 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a code issued before revoke-all is invalid_grant`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId);
      revokeAll({ authState: s.dir }, s.io);
      expect(json(await exchange(s, { code, verifier, clientId })).error).toBe("invalid_grant");
    });
  });

  it(`O54 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the token endpoint takes only form-urlencoded bodies`, async () => {
    await withStand(async (s) => {
      const answer = await postJson(s, "/token", { grant_type: "refresh_token", refresh_token: "x", client_id: "y" });
      expect(answer.status).toBe(400);
      expect(json(answer).error).toBe("invalid_request");
    });
  });

  it(`O55 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a repeated parameter is invalid_request`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId);
      const body = new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CLAUDE_CALLBACK });
      body.append("client_id", clientId);
      const answer = await send(s.socket, "POST", "/token", body.toString(), { "Content-Type": "application/x-www-form-urlencoded" });
      expect(answer.status).toBe(400);
      expect(json(answer).error).toBe("invalid_request");
    });
  });
});

// ================================================================== token endpoint: refresh

describe("mcp --http OAuth — refresh rotation", () => {
  it(`O56 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a refresh grant returns a new refresh token and a working access token`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const answer = await refreshGrant(s, first.refresh, first.clientId, { resource: RESOURCE });
      expect(answer.status).toBe(200);
      const body = json(answer);
      expect(body.refresh_token).not.toBe(first.refresh);
      expect((await mcpCall(s, String(body.access_token))).status).toBe(200);
    });
  });

  it(`O57 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a rotated refresh token presented after the replay window is invalid_grant`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(200);
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      const again = await refreshGrant(s, first.refresh, first.clientId);
      expect(again.status).toBe(400);
      expect(json(again).error).toBe("invalid_grant");
    });
  });

  it(`O58 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c reusing a rotated refresh token after the replay window revokes the family: the newest access token stops working`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const second = json(await refreshGrant(s, first.refresh, first.clientId));
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      await refreshGrant(s, first.refresh, first.clientId);
      expect((await mcpCall(s, String(second.access_token))).status).toBe(401);
    });
  });

  it(`O59 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c reusing a rotated refresh token after the replay window revokes the family: the newest refresh token is invalid_grant`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const second = json(await refreshGrant(s, first.refresh, first.clientId));
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      await refreshGrant(s, first.refresh, first.clientId);
      expect(json(await refreshGrant(s, String(second.refresh_token), first.clientId)).error).toBe("invalid_grant");
    });
  });

  it(`O60 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c after a refresh the old refresh token is kept as spent, by hash`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      await refreshGrant(s, first.refresh, first.clientId);
      const stored = JSON.parse(readFileSync(join(s.dir, STATE_FILES.tokens), "utf8")) as { refresh: Record<string, { rotated: boolean }> };
      expect(stored.refresh[createHash("sha256").update(first.refresh).digest("hex")]?.rotated).toBe(true);
    });
  });

  it(`O61 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a refresh token presented by another client is invalid_grant and stays usable by its own`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const other = await register(s);
      expect(json(await refreshGrant(s, first.refresh, other)).error).toBe("invalid_grant");
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(200);
    });
  });

  it(`O62 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a refresh token expires after 30 days`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      s.clock.t += REFRESH_TOKEN_TTL_MS;
      expect(json(await refreshGrant(s, first.refresh, first.clientId)).error).toBe("invalid_grant");
    });
  });

  it(`O63 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c revoke-all stops every access token`, async () => {
    await withStand(async (s) => {
      const a = await tokensFor(s);
      const b = await tokensFor(s);
      revokeAll({ authState: s.dir }, s.io);
      s.clock.t += 1;
      expect((await mcpCall(s, a.access)).status).toBe(401);
      expect((await mcpCall(s, b.access)).status).toBe(401);
    });
  });

  it(`O64 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c revoke-all stops every refresh token; tokens issued later work`, async () => {
    await withStand(async (s) => {
      const a = await tokensFor(s);
      revokeAll({ authState: s.dir }, s.io);
      s.clock.t += 1;
      expect(json(await refreshGrant(s, a.refresh, a.clientId)).error).toBe("invalid_grant");
      const fresh = await tokensFor(s, a.clientId);
      expect((await refreshGrant(s, fresh.refresh, a.clientId)).status).toBe(200);
    });
  });

  it(`O65 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a refresh grant for another resource is invalid_target`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      expect(json(await refreshGrant(s, first.refresh, first.clientId, { resource: "https://other.example.test/mcp" })).error).toBe("invalid_target");
    });
  });

  it(`O66 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a refresh token issued for another resource is invalid_grant`, async () => {
    const base = mkdtempSync(join(root, "rs-"));
    const dir = ensureStateDir(join(base, "auth"));
    const store = new AuthStore(dir, () => T0);
    const issued = store.issueTokens("c1", "https://other.example.test/mcp");
    await withStand(async (s) => {
      expect(json(await refreshGrant(s, issued.refreshToken, "c1")).error).toBe("invalid_grant");
    }, { dir });
  });
});

// ================================================================== token endpoint: refresh replay window

/** The stored refresh record of `token` (by hash). */
function storedRefresh(s: Stand, token: string): Record<string, unknown> | undefined {
  const stored = JSON.parse(readFileSync(join(s.dir, STATE_FILES.tokens), "utf8")) as { refresh: Record<string, Record<string, unknown>> };
  return stored.refresh[createHash("sha256").update(token).digest("hex")];
}

describe("mcp --http OAuth — refresh replay window", () => {
  it(`O102 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c two refreshes sent at once with one token both get a working pair, and the family stays alive`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const [a, b] = await Promise.all([refreshGrant(s, first.refresh, first.clientId), refreshGrant(s, first.refresh, first.clientId)]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const pa = json(a);
      const pb = json(b);
      expect(pa.refresh_token).not.toBe(pb.refresh_token);
      expect((await mcpCall(s, String(pa.access_token))).status).toBe(200);
      expect((await mcpCall(s, String(pb.access_token))).status).toBe(200);
      expect((await refreshGrant(s, String(pa.refresh_token), first.clientId)).status).toBe(200);
    });
  });

  it(`O103 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a repeat inside the window is a replay line in the security journal, without tokens`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const one = json(await refreshGrant(s, first.refresh, first.clientId));
      const two = json(await refreshGrant(s, first.refresh, first.clientId));
      const lines = journal(s).filter((entry) => entry.event === "refresh").map((entry) => `${String(entry.method)}/${String(entry.client)}/${String(entry.outcome)}`);
      expect(lines).toEqual([`refresh_token/${first.clientId}/ok`, `refresh_token/${first.clientId}/replay`]);
      expect(journal(s, STATE_FILES.journalNoise).filter((entry) => entry.event === "refresh")).toEqual([]);
      const text = readFileSync(join(s.dir, STATE_FILES.journal), "utf8");
      for (const secret of [first.refresh, String(one.refresh_token), String(one.access_token), String(two.refresh_token), String(two.access_token)]) expect(text).not.toContain(secret);
    });
  });

  it(`O104 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a repeat after a lost answer, just inside the window, gets a pair of the same family`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(200);
      s.clock.t += REFRESH_REPLAY_WINDOW_MS - 1;
      const again = await refreshGrant(s, first.refresh, first.clientId);
      expect(again.status).toBe(200);
      expect((await mcpCall(s, String(json(again).access_token))).status).toBe(200);
      const families = s.store.listFamilies();
      expect(families).toHaveLength(1);
      expect(families[0]?.active).toBe(true);
    });
  });

  it(`O105 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the window is counted from the rotation, not from the last repeat: at 60 s the repeat revokes the family`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(200);
      s.clock.t += REFRESH_REPLAY_WINDOW_MS - 1;
      const replayed = json(await refreshGrant(s, first.refresh, first.clientId));
      s.clock.t += 1;
      const late = await refreshGrant(s, first.refresh, first.clientId);
      expect(late.status).toBe(400);
      expect(json(late).error).toBe("invalid_grant");
      expect((await mcpCall(s, String(replayed.access_token))).status).toBe(401);
      expect(journal(s).filter((entry) => entry.event === "refresh" && entry.outcome === "reuse")).toHaveLength(1);
    });
  });

  it(`O106 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c inside the window, a repeat after the successor's refresh was presented revokes the family`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const second = json(await refreshGrant(s, first.refresh, first.clientId));
      const third = json(await refreshGrant(s, String(second.refresh_token), first.clientId));
      const again = await refreshGrant(s, first.refresh, first.clientId);
      expect(again.status).toBe(400);
      expect(json(again).error).toBe("invalid_grant");
      expect((await mcpCall(s, String(third.access_token))).status).toBe(401);
    });
  });

  it(`O107 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c inside the window, a repeat after the successor's access token was accepted revokes the family`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const second = json(await refreshGrant(s, first.refresh, first.clientId));
      expect((await mcpCall(s, String(second.access_token))).status).toBe(200);
      const again = await refreshGrant(s, first.refresh, first.clientId);
      expect(again.status).toBe(400);
      expect(json(again).error).toBe("invalid_grant");
      expect((await mcpCall(s, String(second.access_token))).status).toBe(401);
      expect(json(await refreshGrant(s, String(second.refresh_token), first.clientId)).error).toBe("invalid_grant");
    });
  });

  it(`O108 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c past the window, of the unused pairs issued for one token only the newest works`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const lost = json(await refreshGrant(s, first.refresh, first.clientId));
      const kept = json(await refreshGrant(s, first.refresh, first.clientId));
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      expect((await mcpCall(s, String(lost.access_token))).status).toBe(401);
      expect((await mcpCall(s, String(kept.access_token))).status).toBe(200);
      expect((await refreshGrant(s, String(kept.refresh_token), first.clientId)).status).toBe(200);
    });
  });

  it(`O109 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c past the window, a superseded pair presented revokes the family`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const lost = json(await refreshGrant(s, first.refresh, first.clientId));
      const kept = json(await refreshGrant(s, first.refresh, first.clientId));
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      const stale = await refreshGrant(s, String(lost.refresh_token), first.clientId);
      expect(stale.status).toBe(400);
      expect(json(stale).error).toBe("invalid_grant");
      expect((await mcpCall(s, String(kept.access_token))).status).toBe(401);
      expect(journal(s).filter((entry) => entry.event === "refresh" && entry.outcome === "reuse")).toHaveLength(1);
    });
  });

  it(`O110 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c past the window, an unused pair whose sibling is in use stops working`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const older = json(await refreshGrant(s, first.refresh, first.clientId));
      const newer = json(await refreshGrant(s, first.refresh, first.clientId));
      expect((await mcpCall(s, String(older.access_token))).status).toBe(200);
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      expect((await mcpCall(s, String(newer.access_token))).status).toBe(401);
      expect((await mcpCall(s, String(older.access_token))).status).toBe(200);
    });
  });

  it(`O113 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c past the window, two pairs in use both work until one is refreshed; then the other stops`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const [a, b] = await Promise.all([refreshGrant(s, first.refresh, first.clientId), refreshGrant(s, first.refresh, first.clientId)]);
      const pa = json(a);
      const pb = json(b);
      expect((await mcpCall(s, String(pa.access_token))).status).toBe(200);
      expect((await mcpCall(s, String(pb.access_token))).status).toBe(200);
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      expect((await mcpCall(s, String(pa.access_token))).status).toBe(200);
      expect((await mcpCall(s, String(pb.access_token))).status).toBe(200);
      const next = json(await refreshGrant(s, String(pb.refresh_token), first.clientId));
      expect((await mcpCall(s, String(pa.access_token))).status).toBe(401);
      expect((await mcpCall(s, String(next.access_token))).status).toBe(200);
    });
  });

  it(`O119 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c once one pair of a race is refreshed, the other is a reuse even inside the window: the family is revoked`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const [a, b] = await Promise.all([refreshGrant(s, first.refresh, first.clientId), refreshGrant(s, first.refresh, first.clientId)]);
      const pa = json(a);
      const pb = json(b);
      const next = json(await refreshGrant(s, String(pa.refresh_token), first.clientId));
      expect((await mcpCall(s, String(pb.access_token))).status).toBe(401);
      const other = await refreshGrant(s, String(pb.refresh_token), first.clientId);
      expect(json(other).error).toBe("invalid_grant");
      expect((await mcpCall(s, String(next.access_token))).status).toBe(401);
      expect(journal(s).filter((entry) => entry.event === "refresh" && entry.outcome === "reuse")).toHaveLength(1);
    });
  });

  it(`O120 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the window counts from the rotation, not the issue: a token rotated 15 minutes after its issue can be repeated a second later`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      s.clock.t += ACCESS_TOKEN_TTL_MS;
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(200);
      s.clock.t += 1_000;
      const again = await refreshGrant(s, first.refresh, first.clientId);
      expect(again.status).toBe(200);
      expect((await mcpCall(s, String(json(again).access_token))).status).toBe(200);
    });
  });

  it(`O121 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a later rotation in the chain has its window too: two refreshes at once with the second token both get a pair`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const second = json(await refreshGrant(s, first.refresh, first.clientId));
      s.clock.t += ACCESS_TOKEN_TTL_MS;
      const [a, b] = await Promise.all([refreshGrant(s, String(second.refresh_token), first.clientId), refreshGrant(s, String(second.refresh_token), first.clientId)]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect((await mcpCall(s, String(json(a).access_token))).status).toBe(200);
      expect((await mcpCall(s, String(json(b).access_token))).status).toBe(200);
    });
  });

  it(`O122 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a rotated token presented inside the window by another client revokes the family`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const second = json(await refreshGrant(s, first.refresh, first.clientId));
      const stranger = await register(s);
      expect(json(await refreshGrant(s, first.refresh, stranger)).error).toBe("invalid_grant");
      expect((await mcpCall(s, String(second.access_token))).status).toBe(401);
    });
  });

  it(`O123 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the rule past the window holds after the spent token itself has expired and been pruned`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      s.clock.t += REFRESH_TOKEN_TTL_MS - 60_000;
      const lost = json(await refreshGrant(s, first.refresh, first.clientId));
      const kept = json(await refreshGrant(s, first.refresh, first.clientId));
      s.clock.t += 2 * 60_000;
      expect((await mcpCall(s, String(kept.access_token))).status).toBe(200);
      expect(storedRefresh(s, first.refresh)).toBeUndefined();
      expect((await mcpCall(s, String(lost.access_token))).status).toBe(401);
    });
  });

  it(`O124 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a spent token gets up to ${REFRESH_REPLAY_MAX_PAIRS} pairs, its rotation included`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      for (let i = 0; i < REFRESH_REPLAY_MAX_PAIRS; i++) expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(200);
    });
  });

  it(`O125 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the next repeat inside the window is invalid_grant and does not revoke the family`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      let last: Record<string, unknown> = {};
      for (let i = 0; i < REFRESH_REPLAY_MAX_PAIRS; i++) last = json(await refreshGrant(s, first.refresh, first.clientId));
      expect(json(await refreshGrant(s, first.refresh, first.clientId)).error).toBe("invalid_grant");
      expect((await mcpCall(s, String(last.access_token))).status).toBe(200);
      expect(journal(s).filter((entry) => entry.event === "refresh" && entry.outcome === "reuse")).toEqual([]);
    });
  });

  it(`O126 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c every further repeat inside the window is refused too`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      for (let i = 0; i < REFRESH_REPLAY_MAX_PAIRS + 5; i++) await refreshGrant(s, first.refresh, first.clientId);
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(400);
    });
  });

  it(`O127 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c however many repeats come, the stored refresh tokens of a spent token stay bounded`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      for (let i = 0; i < REFRESH_REPLAY_MAX_PAIRS + 5; i++) await refreshGrant(s, first.refresh, first.clientId);
      const stored = JSON.parse(readFileSync(join(s.dir, STATE_FILES.tokens), "utf8")) as { refresh: Record<string, unknown> };
      expect(Object.keys(stored.refresh)).toHaveLength(REFRESH_REPLAY_MAX_PAIRS + 1);
    });
  });

  it(`O128 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the cap counts the pairs of one spent token, not of the family: after a dozen rotations two refreshes at once both get a pair`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      let refresh = first.refresh;
      for (let i = 0; i < REFRESH_REPLAY_MAX_PAIRS + 2; i++) {
        s.clock.t += ACCESS_TOKEN_TTL_MS;
        refresh = String(json(await refreshGrant(s, refresh, first.clientId)).refresh_token);
      }
      s.clock.t += ACCESS_TOKEN_TTL_MS;
      const [a, b] = await Promise.all([refreshGrant(s, refresh, first.clientId), refreshGrant(s, refresh, first.clientId)]);
      expect([a.status, b.status]).toEqual([200, 200]);
    });
  });

  /** Ten pairs for one spent token: the cap is reached. */
  async function capped(s: Stand): Promise<{ first: Tokens; last: Record<string, unknown> }> {
    const first = await tokensFor(s);
    let last: Record<string, unknown> = {};
    for (let i = 0; i < REFRESH_REPLAY_MAX_PAIRS; i++) last = json(await refreshGrant(s, first.refresh, first.clientId));
    return { first, last };
  }

  it(`O129 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a capped token repeated past the window still revokes the family`, async () => {
    await withStand(async (s) => {
      const { first, last } = await capped(s);
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      expect(json(await refreshGrant(s, first.refresh, first.clientId)).error).toBe("invalid_grant");
      expect((await mcpCall(s, String(last.access_token))).status).toBe(401);
    });
  });

  it(`O130 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a capped token repeated by another client inside the window still revokes the family`, async () => {
    await withStand(async (s) => {
      const { first, last } = await capped(s);
      const stranger = await register(s);
      expect(json(await refreshGrant(s, first.refresh, stranger)).error).toBe("invalid_grant");
      expect((await mcpCall(s, String(last.access_token))).status).toBe(401);
    });
  });

  it(`O131 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a capped token repeated after one of its pairs was used still revokes the family`, async () => {
    await withStand(async (s) => {
      const { first, last } = await capped(s);
      expect((await mcpCall(s, String(last.access_token))).status).toBe(200);
      expect(json(await refreshGrant(s, first.refresh, first.clientId)).error).toBe("invalid_grant");
      expect((await mcpCall(s, String(last.access_token))).status).toBe(401);
    });
  });

  it(`O111 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a rotated token from older state, without a rotation time, has no window`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const second = json(await refreshGrant(s, first.refresh, first.clientId));
      const path = join(s.dir, STATE_FILES.tokens);
      const stored = JSON.parse(readFileSync(path, "utf8")) as { refresh: Record<string, Record<string, unknown>> };
      const key = createHash("sha256").update(first.refresh).digest("hex");
      delete stored.refresh[key]?.rotatedAt;
      writeFileSync(path, JSON.stringify(stored), { mode: 0o600 });
      expect(json(await refreshGrant(s, first.refresh, first.clientId)).error).toBe("invalid_grant");
      expect((await mcpCall(s, String(second.access_token))).status).toBe(401);
    });
  });

  it(`O112 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a rotation records its time and marks the token used; the new pair names the token it was issued for`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const rotatedAt = s.clock.t;
      const second = json(await refreshGrant(s, first.refresh, first.clientId));
      expect(storedRefresh(s, first.refresh)).toMatchObject({ rotated: true, rotatedAt, used: true });
      expect(storedRefresh(s, String(second.refresh_token))).toMatchObject({ rotated: false, parent: createHash("sha256").update(first.refresh).digest("hex") });
      expect(storedRefresh(s, String(second.refresh_token))?.used).toBeUndefined();
    });
  });

  it(`O114 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a replay leaves the rotation time as it was; an accepted access token marks its pair used`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const rotatedAt = s.clock.t;
      const second = json(await refreshGrant(s, first.refresh, first.clientId));
      s.clock.t += 1_000;
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(200);
      expect(storedRefresh(s, first.refresh)).toMatchObject({ rotated: true, rotatedAt, used: true });
      expect((await mcpCall(s, String(second.access_token))).status).toBe(200);
      expect(storedRefresh(s, String(second.refresh_token))?.used).toBe(true);
    });
  });

  it(`O115 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a repeat an hour after the rotation revokes the family`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const second = json(await refreshGrant(s, first.refresh, first.clientId));
      s.clock.t += 60 * 60_000;
      expect(json(await refreshGrant(s, first.refresh, first.clientId)).error).toBe("invalid_grant");
      expect(json(await refreshGrant(s, String(second.refresh_token), first.clientId)).error).toBe("invalid_grant");
    });
  });

  it(`O116 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a pair in ordinary use keeps working past the window`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const second = json(await refreshGrant(s, first.refresh, first.clientId));
      expect((await mcpCall(s, String(second.access_token))).status).toBe(200);
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      expect((await mcpCall(s, String(second.access_token))).status).toBe(200);
      expect((await refreshGrant(s, String(second.refresh_token), first.clientId)).status).toBe(200);
    });
  });

  it(`O117 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c revoke-all inside the window: the repeat gets no pair`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(200);
      s.clock.t += 1;
      revokeAll({ authState: s.dir }, s.io);
      s.clock.t += 1;
      expect(json(await refreshGrant(s, first.refresh, first.clientId)).error).toBe("invalid_grant");
    });
  });

  it(`O118 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a family revoked inside the window (its code presented again): the repeat gets no pair`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId);
      const issued = json(await exchange(s, { code, verifier, clientId }));
      expect((await refreshGrant(s, String(issued.refresh_token), clientId)).status).toBe(200);
      expect((await exchange(s, { code, verifier, clientId })).status).toBe(400);
      expect(json(await refreshGrant(s, String(issued.refresh_token), clientId)).error).toBe("invalid_grant");
    });
  });
});

// ================================================================== storage

describe("mcp --http OAuth — the state on disk", () => {
  it(`O67 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c only hashes of tokens are stored`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const text = readFileSync(join(s.dir, STATE_FILES.tokens), "utf8");
      expect(text).not.toContain(first.access);
      expect(text).not.toContain(first.refresh);
      expect(text).toContain(createHash("sha256").update(first.access).digest("hex"));
      expect(text).toContain(createHash("sha256").update(first.refresh).digest("hex"));
    });
  });

  it(`O68 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the state directory is 0700 and every state file 0600`, async () => {
    await withStand(async (s) => {
      await tokensFor(s);
      expect((await enrol(s, new Authenticator())).status).toBe(200);
      expect(statSync(s.dir).mode & 0o777).toBe(0o700);
      const files = readdirSync(s.dir).filter((name) => name.endsWith(".json"));
      expect(files.length).toBeGreaterThanOrEqual(6);
      for (const name of files) expect([name, statSync(join(s.dir, name)).mode & 0o777]).toEqual([name, 0o600]);
    });
  });

  it(`O69 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the journal is 0600`, async () => {
    await withStand(async (s) => {
      await register(s);
      expect(statSync(join(s.dir, STATE_FILES.journal)).mode & 0o777).toBe(0o600);
      expect(statSync(join(s.dir, STATE_FILES.journalNoise)).mode & 0o777).toBe(0o600);
    });
  });

  it(`O70 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a state directory open to group or others is refused, not chmod-ed`, () => {
    const dir = join(mkdtempSync(join(root, "wd-")), "auth");
    mkdirSync(dir);
    chmodSync(dir, 0o750);
    expect(() => ensureStateDir(dir)).toThrow(/open to group or others/);
    expect(statSync(dir).mode & 0o777).toBe(0o750);
  });

  it(`O71 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a symbolic link as the state directory is refused`, () => {
    const base = mkdtempSync(join(root, "ld-"));
    const real = join(base, "real");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(base, "auth"));
    expect(() => ensureStateDir(join(base, "auth"))).toThrow(/is not a directory/);
  });
});

// ================================================================== journal

describe("mcp --http OAuth — the journal holds no secrets", () => {
  it(`O72 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c registrations, logins, token issues, refreshes, revocations and enrolments are journaled with time, event, method, client and outcome`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      await refreshGrant(s, first.refresh, first.clientId);
      await refreshGrant(s, first.refresh, first.clientId);
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      await refreshGrant(s, first.refresh, first.clientId);
      await loginTotp(s, txnOf(await authorize(s, first.clientId)), totp(s) === "000000" ? "111111" : "000000");
      expect((await enrol(s, new Authenticator())).status).toBe(200);
      revokeAll({ authState: s.dir }, s.io);
      const entries = journal(s);
      const noise = journal(s, STATE_FILES.journalNoise);
      for (const entry of [...entries, ...noise]) expect(Object.keys(entry).sort()).toEqual(["client", "event", "method", "outcome", "ts"]);
      expect(noise.map((entry) => `${String(entry.event)}/${String(entry.outcome)}`)).toContain("register/ok");
      const seen = entries.map((entry) => `${String(entry.event)}/${String(entry.method)}/${String(entry.outcome)}`);
      for (const expected of [
        "enrol/totp/ok",
        "login/totp/ok",
        "token/authorization_code/ok",
        "refresh/refresh_token/ok",
        "refresh/refresh_token/replay",
        "refresh/refresh_token/reuse",
        "login/totp/fail",
        "enrol/passkey/ok",
        "revoke/all/ok",
      ]) {
        expect(seen).toContain(expected);
      }
      expect(entries.find((entry) => entry.event === "token")?.client).toBe(first.clientId);
    });
  });

  it(`O73 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c no token, code, TOTP code, secret, challenge or link token appears in the journal`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { verifier, challenge } = pkce();
      const page = await authorize(s, clientId, { challenge });
      const totpCode = totp(s);
      const login = await loginTotp(s, txnOf(page), totpCode);
      const { code } = codeOf(login);
      const issued = json(await exchange(s, { code, verifier, clientId }));
      const rotated = json(await refreshGrant(s, String(issued.refresh_token), clientId));
      const t = enrolmentToken(s);
      expect((await enrol(s, new Authenticator(), {}, t)).status).toBe(200);
      const text = readFileSync(join(s.dir, STATE_FILES.journal), "utf8") + readFileSync(join(s.dir, STATE_FILES.journalNoise), "utf8");
      const secret = (JSON.parse(readFileSync(join(s.dir, STATE_FILES.totp), "utf8")) as { secret: string }).secret;
      for (const value of [
        String(issued.access_token),
        String(issued.refresh_token),
        String(rotated.access_token),
        String(rotated.refresh_token),
        code,
        totpCode,
        secret,
        challenge,
        verifier,
        txnOf(page),
        cfgOf(await authorize(s, clientId)).challenge,
        t,
      ]) {
        expect(text).not.toContain(value);
      }
    });
  });
});

// ================================================================== administration

describe("mcp --http OAuth — administration through the CLI", () => {
  it(`O74 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c totp-enrol prints an otpauth URI once and does not replace a secret without --force`, async () => {
    await withStand(async (s) => {
      s.io.lines.length = 0;
      expect(() => totpEnrol({ authState: s.dir }, s.io)).toThrow(/--force/);
      expect(s.io.lines).toHaveLength(0);
      totpEnrol({ authState: s.dir, force: true }, s.io);
      const uri = new URL(s.io.lines.join("").trim());
      expect(uri.protocol).toBe("otpauth:");
      expect(uri.searchParams.get("secret")).toBe((JSON.parse(readFileSync(join(s.dir, STATE_FILES.totp), "utf8")) as { secret: string }).secret);
      expect(uri.searchParams.get("period")).toBe("30");
      expect(uri.searchParams.get("digits")).toBe("6");
    });
  });

  it(`O74b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a replaced secret starts with a clean replay record: its code works in the same step, the old secret's does not`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const oldCode = totp(s);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), oldCode)).status).toBe(302);
      totpEnrol({ authState: s.dir, force: true }, s.io);
      const newCode = totp(s);
      if (newCode !== oldCode) expect((await loginTotp(s, txnOf(await authorize(s, clientId)), oldCode)).status).toBe(401);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), newCode)).status).toBe(302);
    });
  });

  it(`O75 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c passkey-link prints a link whose token rides in the fragment, never in the query`, async () => {
    await withStand(async (s) => {
      s.io.lines.length = 0;
      passkeyLink({ authState: s.dir, publicUrl: PUBLIC_URL }, s.io);
      const link = new URL(s.io.lines.join("").trim());
      expect(`${link.origin}${link.pathname}`).toBe(`${PUBLIC_URL}/enrol`);
      expect(link.search).toBe("");
      expect(link.hash).toMatch(/^#t=[A-Za-z0-9_-]{43}$/);
    });
  });

  it(`O75b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c passkey-link refuses a public URL that is not https, carries a query or has a malformed path`, async () => {
    await withStand(async (s) => {
      for (const publicUrl of ["http://mcp.example.test", "https://mcp.example.test/base/", "https://mcp.example.test/?x=1", "not a url"]) {
        expect(() => passkeyLink({ authState: s.dir, publicUrl }, s.io)).toThrow(/--public-url/);
      }
    });
  });

  it(`O76 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c tokens lists families without token values; after revoke-all none is active`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      s.io.lines.length = 0;
      listTokens({ authState: s.dir, json: true }, s.io);
      const before = JSON.parse(s.io.lines.join("")) as Array<{ client: string; active: boolean }>;
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({ client: first.clientId, active: true });
      expect(s.io.lines.join("")).not.toContain(first.refresh);
      revokeAll({ authState: s.dir }, s.io);
      s.io.lines.length = 0;
      listTokens({ authState: s.dir, json: true }, s.io);
      expect((JSON.parse(s.io.lines.join("")) as Array<{ active: boolean }>)[0].active).toBe(false);
    });
  });

  it(`O77 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the public URL must be https, or http only on a loopback host`, () => {
    expect(parsePublicUrl("https://mcp.example.test")).toBe("https://mcp.example.test");
    expect(parsePublicUrl("https://mcp.example.test:8443/")).toBe("https://mcp.example.test:8443");
    expect(parsePublicUrl("http://localhost:8080")).toBe("http://localhost:8080");
    for (const url of ["http://mcp.example.test", "ftp://mcp.example.test", "http://127.0.0.2"]) expect(() => parsePublicUrl(url)).toThrow(/https/);
  });

  it(`O77b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the public URL carries no query, fragment or credentials, with or without a path`, () => {
    for (const url of ["https://mcp.example.test/?x=1", "https://mcp.example.test/#x", "https://u:p@mcp.example.test", "https://mcp.example.test/mcp?x=1", "https://mcp.example.test/mcp#x", "https://u@mcp.example.test/mcp"]) {
      expect(() => parsePublicUrl(url)).toThrow(/without query, fragment or credentials/);
    }
  });
});

// ================================================================== review round 1

/** `n` wrong TOTP codes, at most four per authorization. */
async function failTotp(s: Stand, clientId: string, n: number): Promise<void> {
  const wrong = totp(s) === "000000" ? "111111" : "000000";
  let done = 0;
  while (done < n) {
    const txn = txnOf(await authorize(s, clientId));
    for (let i = 0; i < 4 && done < n; i++, done++) expect((await loginTotp(s, txn, wrong)).status).toBe(401);
  }
}

/** Twenty failures spread over two hourly windows: the streak locks TOTP. */
async function lockTotp(s: Stand, clientId: string): Promise<void> {
  for (let n = 0; n < TOTP_LOCKOUT_FAILURES; n += TOTP_HOURLY_LIMIT) {
    await failTotp(s, clientId, TOTP_HOURLY_LIMIT);
    s.clock.t += TOTP_HOURLY_WINDOW_MS + 30_000;
  }
}

describe("mcp --http OAuth — limits an attacker cannot turn against the owner", () => {
  it(`O78 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c wrong enrolment tokens do not count towards the TOTP limits`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      for (let i = 0; i < TOTP_HOURLY_LIMIT + 2; i++) expect((await postJson(s, "/enrol/options", { t: randomBytes(32).toString("base64url") })).status).toBe(403);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(302);
    });
  });

  it(`O78b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a passkey can still be enrolled while TOTP is cut off`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      await failTotp(s, clientId, TOTP_HOURLY_LIMIT);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(429);
      expect((await enrol(s, new Authenticator())).status).toBe(200);
    });
  });

  it(`O79 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c twenty failed codes in a row lock TOTP beyond the hourly window, on disk`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      await lockTotp(s, clientId);
      const answer = await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s));
      expect(answer.status).toBe(429);
      expect(answer.body).toContain("totp-unlock");
      expect(journal(s, STATE_FILES.journalNoise).some((entry) => entry.event === "login" && entry.outcome === "locked")).toBe(true);
      expect(new AuthStore(s.dir, () => s.clock.t).totpLimit()).toBe("locked");
    });
  });

  it(`O79b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a passkey login ends the streak: TOTP works again`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      await lockTotp(s, clientId);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(429);
      expect((await passkeyLogin(s, authenticator, clientId)).status).toBe(200);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(302);
    });
  });

  it(`O79c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c mcp-auth totp-unlock lifts the lock`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      await lockTotp(s, clientId);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(429);
      totpUnlock({ authState: s.dir }, s.io);
      s.clock.t += 1;
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(302);
    });
  });

  it(`O79d @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a successful TOTP login ends the streak`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      await failTotp(s, clientId, TOTP_HOURLY_LIMIT - 1);
      s.clock.t += TOTP_HOURLY_WINDOW_MS + 30_000;
      await failTotp(s, clientId, TOTP_HOURLY_LIMIT - 1);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(302);
      s.clock.t += TOTP_HOURLY_WINDOW_MS + 30_000;
      await failTotp(s, clientId, 2);
      expect(s.store.totpLimit()).toBe("ok");
    });
  });

  it(`O79e @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c totp-unlock is written by the CLI and journaled`, async () => {
    await withStand(async (s) => {
      totpUnlock({ authState: s.dir }, s.io);
      expect(statSync(join(s.dir, STATE_FILES.totpUnlock)).mode & 0o777).toBe(0o600);
      expect(journal(s).some((entry) => entry.event === "enrol" && entry.method === "totp-unlock" && entry.outcome === "ok")).toBe(true);
    });
  });

  it(`O81 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a sign-in page expires after ten minutes`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const txn = txnOf(await authorize(s, clientId));
      s.clock.t += AUTHORIZATION_TTL_MS;
      const answer = await loginTotp(s, txn, totp(s));
      expect(answer.status).toBe(400);
      expect(answer.headers.location).toBeUndefined();
    });
  });

  it(`O82 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a journal is rotated past 1 MiB`, async () => {
    await withStand(async (s) => {
      expect(MAX_JOURNAL_BYTES).toBe(1024 * 1024);
      writeFileSync(join(s.dir, STATE_FILES.journalNoise), "x".repeat(1024 * 1024 + 1), { mode: 0o600 });
      await register(s);
      expect(statSync(join(s.dir, `${STATE_FILES.journalNoise}.1`)).size).toBe(1024 * 1024 + 1);
      expect(statSync(join(s.dir, STATE_FILES.journalNoise)).size).toBeLessThan(1000);
    });
  });

  it(`O82b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a flood of unauthenticated noise does not rotate the security events away`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      expect((await loginTotp(s, txnOf(await authorize(s, clientId)), totp(s))).status).toBe(302);
      for (let i = 0; i < 3 * Math.ceil((1024 * 1024) / 90); i++) s.store.journal({ event: "register", method: null, client: null, outcome: "refused", noise: true });
      expect(journal(s).some((entry) => entry.event === "login" && entry.outcome === "ok")).toBe(true);
    });
  });
});

describe("mcp --http OAuth — the login page and the endpoints' edges", () => {
  it(`O83 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a client name with markup is escaped on the login page`, async () => {
    await withStand(async (s) => {
      const answer = await postJson(s, "/register", { redirect_uris: [CLAUDE_CALLBACK], client_name: '<img src=x onerror="alert(1)">' });
      const page = await authorize(s, String(json(answer).client_id));
      expect(page.body).toContain("&#60;img");
      expect(page.body).not.toContain("<img");
    });
  });

  it(`O83b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the login page forbids framing and posts forms only to itself and the client's redirect origin`, async () => {
    await withStand(async (s) => {
      const page = await authorize(s, await register(s));
      const csp = String(page.headers["content-security-policy"]);
      expect(csp).toContain("form-action 'self' https://claude.ai;");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/);
      expect(page.headers["x-frame-options"]).toBe("DENY");
      expect(page.headers["cache-control"]).toBe("no-store");
    });
  });

  it(`O84 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c bodies of the form and JSON endpoints are limited`, async () => {
    await withStand(async (s) => {
      const big = "x".repeat(MAX_FORM_BYTES + 1);
      // The server closes the connection after 413, so the client may see EPIPE while still writing.
      const status = (path: string, body: string, type: string): Promise<number> =>
        new Promise((done, fail) => {
          const req = request({ socketPath: s.socket, path, method: "POST", headers: { "Content-Type": type } }, (res) => {
            done(res.statusCode ?? 0);
            res.resume();
          });
          req.on("error", () => undefined);
          // Written, not ended: the answer must come before the client finishes (as H34 does for /mcp).
          req.write(body);
          setTimeout(() => fail(new Error("no answer before the body ended")), 3000);
        });
      expect(await status("/token", `grant_type=refresh_token&pad=${big}`, "application/x-www-form-urlencoded")).toBe(413);
      expect(await status("/register", JSON.stringify({ redirect_uris: [CLAUDE_CALLBACK], client_name: big }), "application/json")).toBe(413);
    });
  });

  it(`O86 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an internal error answers a bare server_error; the details go to the log`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      chmodSync(join(s.dir, STATE_FILES.tokens), 0o000);
      try {
        const answer = await refreshGrant(s, first.refresh, first.clientId);
        expect(answer.status).toBe(500);
        expect(json(answer)).toEqual({ error: "server_error", error_description: "internal error" });
        expect(answer.body).not.toContain(s.dir);
        expect(s.errors.join("\n")).toContain(STATE_FILES.tokens);
      } finally {
        chmodSync(join(s.dir, STATE_FILES.tokens), 0o600);
      }
    });
  });

  it(`O87 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a TOTP login on an unknown sign-in is journaled (as noise)`, async () => {
    await withStand(async (s) => {
      expect((await loginTotp(s, "no-such-sign-in", "123456")).status).toBe(400);
      expect(journal(s, STATE_FILES.journalNoise).map((entry) => `${String(entry.event)}/${String(entry.method)}/${String(entry.client)}/${String(entry.outcome)}`)).toContain("login/totp/null/fail");
    });
  });

  it(`O87b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a passkey login on an unknown sign-in is journaled (as noise)`, async () => {
    await withStand(async (s) => {
      expect((await postJson(s, "/authorize/passkey", { txn: "no-such-sign-in" })).status).toBe(400);
      expect(journal(s, STATE_FILES.journalNoise).map((entry) => `${String(entry.event)}/${String(entry.method)}/${String(entry.client)}/${String(entry.outcome)}`)).toContain("login/passkey/null/fail");
    });
  });

  it(`O87c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c incomplete token and refresh requests are journaled (as noise)`, async () => {
    await withStand(async (s) => {
      expect((await postForm(s, "/token", { grant_type: "authorization_code", client_id: "c" })).status).toBe(400);
      expect((await postForm(s, "/token", { grant_type: "refresh_token", client_id: "d" })).status).toBe(400);
      const seen = journal(s, STATE_FILES.journalNoise).map((entry) => `${String(entry.event)}/${String(entry.method)}/${String(entry.client)}/${String(entry.outcome)}`);
      expect(seen).toContain("token/authorization_code/c/fail");
      expect(seen).toContain("refresh/refresh_token/d/fail");
    });
  });

  it(`O89 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the bearer scheme is case-insensitive`, async () => {
    await withStand(async (s) => {
      const { accessToken } = s.store.issueTokens("c", RESOURCE);
      const answer = await send(s.socket, "POST", "/mcp", TOOL_CALL, { "Content-Type": "application/json", Authorization: `bearer ${accessToken}` });
      expect(answer.status).toBe(200);
    });
  });
});

/** The status lines a raw client sees for a request that announces `Expect: 100-continue` and sends its body only after 100. */
function expectContinue(socket: string, headers: Record<string, string>): Promise<string[]> {
  return new Promise((resolvePromise, reject) => {
    const client = connect(socket);
    const body = rpc(1, "tools/list");
    let text = "";
    let sent = false;
    const timer = setTimeout(() => {
      client.destroy();
      resolvePromise(text.split("\r\n").filter((line) => line.startsWith("HTTP/1.1")));
    }, 1500);
    client.on("data", (chunk) => {
      text += chunk.toString("utf8");
      if (!sent && text.includes("HTTP/1.1 100")) {
        sent = true;
        client.write(body);
      }
    });
    client.on("error", reject);
    client.on("close", () => {
      clearTimeout(timer);
      resolvePromise(text.split("\r\n").filter((line) => line.startsWith("HTTP/1.1")));
    });
    const lines = [`POST /mcp HTTP/1.1`, "Host: x", "Content-Type: application/json", `Content-Length: ${Buffer.byteLength(body)}`, "Expect: 100-continue"];
    for (const [key, value] of Object.entries(headers)) lines.push(`${key}: ${value}`);
    client.write(lines.join("\r\n") + "\r\n\r\n");
  });
}

describe("mcp --http OAuth — Expect: 100-continue", () => {
  it(`O88 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a request without a token is answered 401 at once, never invited to send its body`, async () => {
    await withStand(async (s) => {
      const lines = await expectContinue(s.socket, {});
      expect(lines[0]).toBe("HTTP/1.1 401 Unauthorized");
      expect(lines.some((line) => line.startsWith("HTTP/1.1 100"))).toBe(false);
    });
  });

  it(`O88b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a request with a valid token is invited to send its body and is served`, async () => {
    await withStand(async (s) => {
      const { accessToken } = s.store.issueTokens("c", RESOURCE);
      const lines = await expectContinue(s.socket, { Authorization: `Bearer ${accessToken}`, Connection: "close" });
      expect(lines.slice(0, 2)).toEqual(["HTTP/1.1 100 Continue", "HTTP/1.1 200 OK"]);
    });
  });
});

// ================================================================== the start of the server

function fakeProc(): EventEmitter & { exit: () => void; umask: () => number; stderr: { write: (text: string) => boolean; text: string } } {
  const stderr = {
    text: "",
    write(text: string) {
      this.text += text;
      return true;
    },
  };
  return Object.assign(new EventEmitter(), { exit() {}, umask: () => 0o022, stderr });
}

/** Wait until `predicate` holds (a closed socket is unlinked asynchronously). */
async function until(predicate: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

function freshStart(): { base: string; vaultDir: string; authState: string; socket: string } {
  const base = mkdtempSync(join(root, "st-"));
  const vaultDir = join(base, "vault");
  mkdirSync(vaultDir);
  return { base, vaultDir, authState: ensureStateDir(join(base, "auth")), socket: join(base, "s.sock") };
}

function startOn(where: { vaultDir: string; authState: string; socket: string }, proc = fakeProc()) {
  return startHttpMode(
    { socket: where.socket, vault: where.vaultDir, publicUrl: PUBLIC_URL, authState: where.authState },
    { version: "t", makeRunner: () => async () => ({ stdout: "", stderr: "", exitCode: 0 }), proc },
  );
}

describe("mcp --http OAuth — the start of the server", () => {
  it(`O85 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the server lock refuses a live holder and takes over a crashed one`, async () => {
    const dir = ensureStateDir(join(mkdtempSync(join(root, "lk-")), "auth"));
    const lock = join(dir, STATE_FILES.serverLock);
    const release = await acquireServerLock(dir);
    await expect(acquireServerLock(dir)).rejects.toThrow(/another server/);
    release();
    await until(() => !existsSync(lock));
    // A holder that dies without closing leaves its socket file behind.
    spawnSync(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(lock)}, () => process.kill(process.pid, "SIGKILL"))`]);
    expect(existsSync(lock)).toBe(true);
    const again = await acquireServerLock(dir);
    expect(statSync(lock).isSocket()).toBe(true);
    again();
  });

  it(`O85b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a second server on the same auth state does not start`, async () => {
    const where = freshStart();
    const release = await acquireServerLock(where.authState);
    try {
      await expect(startOn(where)).rejects.toThrow(/another server/);
      expect(existsSync(where.socket)).toBe(false);
    } finally {
      release();
    }
  });

  it(`O85c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a start that fails after taking the lock gives it back`, async () => {
    const where = freshStart();
    const occupant = await listenOnSocket(async (_req, res) => void res.end(), where.socket);
    try {
      await expect(startOn(where)).rejects.toThrow(/another server is listening/);
      await until(() => !existsSync(join(where.authState, STATE_FILES.serverLock)));
      (await acquireServerLock(where.authState))();
    } finally {
      await new Promise<void>((done) => occupant.close(() => done()));
    }
  });

  it(`O85d @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a server stopped by SIGTERM gives the lock back`, async () => {
    const where = freshStart();
    const proc = fakeProc();
    await startOn(where, proc);
    proc.emit("SIGTERM");
    await until(() => !existsSync(join(where.authState, STATE_FILES.serverLock)));
    (await acquireServerLock(where.authState))();
  });

  it(`O85e @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an auth state path too long for its lock socket is refused with a clear error`, async () => {
    const base = mkdtempSync(join(root, "ln-"));
    const dir = ensureStateDir(join(base, "a".repeat(Math.max(1, MAX_LOCK_PATH_BYTES - base.length))));
    expect(Buffer.byteLength(join(dir, STATE_FILES.serverLock))).toBeGreaterThan(MAX_LOCK_PATH_BYTES);
    await expect(acquireServerLock(dir)).rejects.toThrow(/too long for its lock socket/);
  });

  it(`O90 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the start warns when no passkey is enrolled, and only then`, async () => {
    const where = freshStart();
    const start = async (): Promise<string> => {
      const proc = fakeProc();
      await startOn(where, proc);
      proc.emit("SIGTERM");
      await until(() => !existsSync(join(where.authState, STATE_FILES.serverLock)) && !existsSync(where.socket));
      return proc.stderr.text;
    };
    expect(await start()).toContain("no passkey is enrolled");
    new AuthStore(where.authState).addPasskey({ id: "p1", jwk: { kty: "EC" }, signCount: 0 });
    expect(await start()).not.toContain("no passkey is enrolled");
  });
});

// ================================================================== review round 2

describe("mcp --http OAuth — a sign-in in progress is a sealed handle", () => {
  it(`O91 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a forged or altered sign-in handle is refused`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s, [CLAUDE_CALLBACK, LOOPBACK]);
      const txn = txnOf(await authorize(s, clientId));
      const [payload, seal] = txn.split(".");
      const fields = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown[];
      fields[2] = "http://localhost:4444/callback";
      const altered = `${Buffer.from(JSON.stringify(fields)).toString("base64url")}.${seal}`;
      // A different first character always changes the seal (a fixed suffix would coincide now and then).
      const resealed = `${payload}.${seal.startsWith("A") ? "B" : "A"}${seal.slice(1)}`;
      for (const forged of [altered, resealed, "x.y", payload]) {
        const answer = await loginTotp(s, forged, totp(s));
        expect(answer.status).toBe(400);
        expect(answer.headers.location).toBeUndefined();
      }
      expect((await loginTotp(s, txn, totp(s))).status).toBe(302);
    });
  });

  it(`O92 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a sign-in handle issues one code only`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const txn = txnOf(await authorize(s, clientId));
      expect((await loginTotp(s, txn, totp(s))).status).toBe(302);
      s.clock.t += 30_000;
      const again = await loginTotp(s, txn, totp(s));
      expect(again.status).toBe(400);
      expect(again.headers.location).toBeUndefined();
    });
  });

  it(`O93 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a broken TOTP failure record does not undo a passkey sign-in`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      await failTotp(s, clientId, 1);
      writeFileSync(join(s.dir, STATE_FILES.totpFailures), "{broken", { mode: 0o600 });
      expect((await passkeyLogin(s, authenticator, clientId)).status).toBe(200);
      expect(s.errors.join("\n")).toContain("TOTP failures");
    });
  });

  it(`O88c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c an OAuth endpoint answers Expect: 100-continue`, async () => {
    await withStand(async (s) => {
      const lines = await new Promise<string[]>((resolvePromise, reject) => {
        const client = connect(s.socket);
        const body = "grant_type=refresh_token&refresh_token=x&client_id=y";
        let text = "";
        let sent = false;
        const timer = setTimeout(() => {
          client.destroy();
          resolvePromise(text.split("\r\n").filter((line) => line.startsWith("HTTP/1.1")));
        }, 1500);
        client.on("data", (chunk) => {
          text += chunk.toString("utf8");
          if (!sent && text.includes("HTTP/1.1 100")) {
            sent = true;
            client.write(body);
          }
        });
        client.on("error", reject);
        client.on("close", () => {
          clearTimeout(timer);
          resolvePromise(text.split("\r\n").filter((line) => line.startsWith("HTTP/1.1")));
        });
        client.write(
          ["POST /token HTTP/1.1", "Host: x", "Content-Type: application/x-www-form-urlencoded", `Content-Length: ${body.length}`, "Expect: 100-continue", "Connection: close"].join("\r\n") +
            "\r\n\r\n",
        );
      });
      expect(lines.slice(0, 2)).toEqual(["HTTP/1.1 100 Continue", "HTTP/1.1 400 Bad Request"]);
    });
  });
});

// ================================================================== review round 3

describe("mcp --http OAuth — the security journal records changes, not presentations", () => {
  /** Run `act` three times and require the security journal to stay byte-identical while the noise journal grows. */
  async function noiseOnly(s: Stand, act: (i: number) => Promise<void>): Promise<void> {
    const before = readFileSync(join(s.dir, STATE_FILES.journal), "utf8");
    const noise = journal(s, STATE_FILES.journalNoise).length;
    for (let i = 0; i < 3; i++) await act(i);
    expect(readFileSync(join(s.dir, STATE_FILES.journal), "utf8")).toBe(before);
    expect(journal(s, STATE_FILES.journalNoise).length).toBeGreaterThanOrEqual(noise + 3);
  }

  it(`O94 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c registrations, unknown sign-in handles, incomplete requests and bad enrolment links never touch the security journal`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      await noiseOnly(s, async (i) => {
        await register(s);
        expect((await loginTotp(s, `unknown-${i}`, "123456")).status).toBe(400);
        expect((await postJson(s, "/authorize/passkey", { txn: `unknown-${i}` })).status).toBe(400);
        expect((await postForm(s, "/token", { grant_type: "authorization_code", client_id: clientId })).status).toBe(400);
        expect((await postJson(s, "/enrol/options", { t: `unknown-${i}` })).status).toBe(403);
      });
    });
  });

  it(`O94b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c unknown authorization codes never touch the security journal`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      await noiseOnly(s, async (i) => {
        expect((await exchange(s, { code: `unknown-${i}`, verifier: "v".repeat(43), clientId })).status).toBe(400);
      });
    });
  });

  it(`O94c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c unknown refresh tokens never touch the security journal`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      await noiseOnly(s, async (i) => {
        expect((await refreshGrant(s, `unknown-${i}`, clientId)).status).toBe(400);
      });
    });
  });

  it(`O94d @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c failed passkey assertions never touch the security journal`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      const stranger = new Authenticator();
      await noiseOnly(s, async () => {
        expect((await passkeyLogin(s, stranger, clientId)).status).toBe(401);
      });
    });
  });

  it(`O95 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the table of failed sign-ins is bounded: past its cap the oldest entry gives way`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      const stranger = new Authenticator();
      const first = cfgOf(await authorize(s, clientId));
      for (let i = 0; i < 5; i++) await postJson(s, "/authorize/passkey", { txn: first.txn, ...stranger.assertion(first.challenge) });
      expect((await postJson(s, "/authorize/passkey", { txn: first.txn, ...authenticator.assertion(first.challenge) })).status).toBe(400);
      for (let i = 0; i < MAX_TRACKED_FAILED_SIGN_INS; i++) {
        const other = cfgOf(await authorize(s, clientId));
        await postJson(s, "/authorize/passkey", { txn: other.txn, ...stranger.assertion(other.challenge) });
      }
      expect((await postJson(s, "/authorize/passkey", { txn: first.txn, ...authenticator.assertion(first.challenge) })).status).toBe(200);
    });
  }, 60_000);

  it(`O96 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a dead refresh token presented again and again adds no security line after the reuse`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(200);
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(400);
      const before = journal(s).length;
      expect(journal(s).filter((entry) => entry.event === "refresh" && entry.outcome === "reuse")).toHaveLength(1);
      for (let i = 0; i < 5; i++) expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(400);
      expect(journal(s).length).toBeLessThanOrEqual(before + 1);
    });
  });

  it(`O97 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a used authorization code presented again and again is one security line`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId);
      expect((await exchange(s, { code, verifier, clientId })).status).toBe(200);
      for (let i = 0; i < 5; i++) expect((await exchange(s, { code, verifier, clientId })).status).toBe(400);
      expect(journal(s).filter((entry) => entry.event === "token" && entry.outcome === "reuse")).toHaveLength(1);
    });
  });

  it(`O97b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the family a reused code bought is written revoked once, not on every presentation`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId);
      expect((await exchange(s, { code, verifier, clientId })).status).toBe(200);
      expect((await exchange(s, { code, verifier, clientId })).status).toBe(400);
      const path = join(s.dir, STATE_FILES.tokens);
      const inode = statSync(path).ino;
      for (let i = 0; i < 3; i++) expect((await exchange(s, { code, verifier, clientId })).status).toBe(400);
      expect(statSync(path).ino).toBe(inode);
    });
  });

  it(`O98 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c repeated failures on a live token family are one security line`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const other = await register(s);
      for (let i = 0; i < 5; i++) expect((await refreshGrant(s, first.refresh, other)).status).toBe(400);
      expect(journal(s).filter((entry) => entry.event === "refresh" && entry.outcome === "fail")).toHaveLength(1);
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(200);
    });
  });

  it(`O99 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a reuse reaches the security journal even after an earlier failure on its family`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      const stranger = await register(s);
      expect((await refreshGrant(s, first.refresh, stranger)).status).toBe(400);
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(200);
      s.clock.t += REFRESH_REPLAY_WINDOW_MS;
      expect((await refreshGrant(s, first.refresh, first.clientId)).status).toBe(400);
      expect(journal(s).filter((entry) => entry.event === "refresh" && entry.outcome === "reuse")).toHaveLength(1);
    });
  });

  it(`O100 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the owner's harmless failure does not hide a stranger's attempt with the same family`, async () => {
    await withStand(async (s) => {
      const first = await tokensFor(s);
      expect((await refreshGrant(s, first.refresh, first.clientId, { resource: "https://elsewhere.example/mcp" })).status).toBe(400);
      const stranger = await register(s);
      expect((await refreshGrant(s, first.refresh, stranger)).status).toBe(400);
      expect(journal(s).filter((entry) => entry.event === "refresh" && entry.outcome === "fail").map((entry) => entry.client)).toEqual([first.clientId, first.clientId]);
    });
  });

  it(`O101 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a journal rotation that fails leaves no copy behind`, async () => {
    await withStand(async (s) => {
      const path = join(s.dir, STATE_FILES.journalNoise);
      writeFileSync(path, "x".repeat(MAX_JOURNAL_BYTES + 1), { mode: 0o600 });
      mkdirSync(`${path}.1`);
      for (let i = 0; i < 3; i++) expect(() => s.store.journal({ event: "register", method: null, client: null, outcome: "refused", noise: true })).toThrow();
      expect(readdirSync(s.dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      expect(statSync(path).size).toBe(MAX_JOURNAL_BYTES + 1);
    });
  });
});

// ================================================================== a public URL with a path (phase F2b)

/** The connector address under a path: Claude reaches the server only on port 443, next to another service at the root. */
const PATH_URL = `${PUBLIC_URL}/mcp`;
const INITIALIZE = rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });

/** MCP endpoint of the path layout: the proxy removed the path, the request arrives as `/`. */
function pathMcpCall(s: Stand, token: string | null, body = TOOL_CALL): Promise<Answer> {
  return send(s.socket, "POST", "/", body, token === null ? { "Content-Type": "application/json" } : { "Content-Type": "application/json", Authorization: `Bearer ${token}` });
}

/**
 * A stand-in for Tailscale Funnel `--set-path <prefix>` (measured 2026-12-14 on a
 * temporary port): `<prefix>` and `<prefix>/` arrive as `/`, `<prefix>/rest` as
 * `/rest`, the query is kept; X-Forwarded-Host / -Proto are added and no
 * X-Forwarded-Prefix. Every other path belongs to another service at the host
 * root, which answers 404 JSON (the mini-app does). `requests` records every path
 * the client asked for, in order.
 */
async function withStrippingProxy<T>(socket: string, prefix: string, fn: (proxy: { fetch: (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<Answer>; requests: string[] }) => Promise<T>): Promise<T> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const raw = req.url ?? "/";
    requests.push(raw);
    const at = raw.indexOf("?");
    const path = at === -1 ? raw : raw.slice(0, at);
    if (path !== prefix && !path.startsWith(`${prefix}/`)) {
      req.resume();
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not-found" }));
      return;
    }
    const rest = path.slice(prefix.length) === "" ? "/" : path.slice(prefix.length);
    const headers: IncomingHttpHeaders = { ...req.headers, host: "localhost", "x-forwarded-host": "mcp.example.test", "x-forwarded-proto": "https" };
    const upstream = request({ socketPath: socket, path: `${rest}${at === -1 ? "" : raw.slice(at)}`, method: req.method, headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const port = (server.address() as AddressInfo).port;
  const fetchPublic = (url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Answer> =>
    new Promise((resolvePromise, reject) => {
      const target = new URL(url);
      expect(target.origin).toBe(PUBLIC_URL);
      const req = request({ host: "127.0.0.1", port, path: `${target.pathname}${target.search}`, method: init.method ?? "GET", headers: init.headers ?? {} }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      if (init.body !== undefined) req.write(init.body);
      req.end();
    });
  try {
    return await fn({ fetch: fetchPublic, requests });
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

/** The metadata URLs an MCP client tries for an issuer, in the order of the MCP authorization specification (2025-11-25) and of `@modelcontextprotocol/sdk` 1.29.0 `buildDiscoveryUrls`. */
function discoveryUrls(issuer: string): string[] {
  const url = new URL(issuer);
  if (url.pathname === "/") return [`${url.origin}/.well-known/oauth-authorization-server`, `${url.origin}/.well-known/openid-configuration`];
  const path = url.pathname.replace(/\/$/, "");
  return [`${url.origin}/.well-known/oauth-authorization-server${path}`, `${url.origin}/.well-known/openid-configuration${path}`, `${url.origin}${path}/.well-known/openid-configuration`];
}

describe("mcp --http OAuth — a public URL with a path, behind a proxy that removes it", () => {
  it(`O132 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a public URL may carry a path: it is kept, the origin is still accepted as before`, () => {
    expect(parsePublicUrl("https://mcp.example.test/mcp")).toBe("https://mcp.example.test/mcp");
    expect(parsePublicUrl("https://mcp.example.test/a/b-c_d.e~f")).toBe("https://mcp.example.test/a/b-c_d.e~f");
    expect(parsePublicUrl("https://mcp.example.test/x/../mcp")).toBe("https://mcp.example.test/mcp");
    expect(parsePublicUrl("http://localhost:8080/mcp")).toBe("http://localhost:8080/mcp");
    expect(parsePublicUrl("https://mcp.example.test/")).toBe("https://mcp.example.test");
  });

  it(`O133 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a path with a trailing slash, an empty segment or percent-encoding is refused`, () => {
    for (const url of ["https://mcp.example.test/mcp/", "https://mcp.example.test//mcp", "https://mcp.example.test/a//b", "https://mcp.example.test/m%20cp", "https://mcp.example.test/m%41cp", "https://mcp.example.test/m:cp"]) {
      expect(() => parsePublicUrl(url)).toThrow(/path must be segments/);
    }
  });

  it(`O134 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path the MCP endpoint arrives as /: 401 names the metadata under the path, a valid token is served, /mcp is 404`, async () => {
    await withStand(
      async (s) => {
        const refused = await pathMcpCall(s, null);
        expect(refused.status).toBe(401);
        expect(refused.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${PATH_URL}/.well-known/oauth-protected-resource"`);
        expect(s.calls).toHaveLength(0);
        const { accessToken } = s.store.issueTokens("c", PATH_URL);
        expect((await pathMcpCall(s, accessToken)).status).toBe(200);
        expect(s.calls).toHaveLength(1);
        const headers = { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` };
        for (const path of ["/mcp", "/mcp/", "/x"]) expect((await send(s.socket, "POST", path, TOOL_CALL, headers)).status).toBe(404);
        expect(s.calls).toHaveLength(1);
      },
      { publicUrl: PATH_URL },
    );
  });

  it(`O135 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path the resource is the public URL itself and the protected-resource metadata lives under the path only`, async () => {
    await withStand(
      async (s) => {
        const prm = await send(s.socket, "GET", "/.well-known/oauth-protected-resource");
        expect(prm.status).toBe(200);
        expect(json(prm)).toMatchObject({ resource: PATH_URL, authorization_servers: [PATH_URL] });
        expect((await send(s.socket, "GET", "/.well-known/oauth-protected-resource/mcp")).status).toBe(404);
        const { accessToken } = s.store.issueTokens("c", `${PATH_URL}/mcp`);
        expect((await pathMcpCall(s, accessToken)).status).toBe(401);
      },
      { publicUrl: PATH_URL },
    );
  });

  it(`O136 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path the authorization-server metadata is served at <url>/.well-known/oauth-authorization-server and as OpenID configuration, every endpoint under the path`, async () => {
    await withStand(
      async (s) => {
        const expected = {
          issuer: PATH_URL,
          authorization_endpoint: `${PATH_URL}/authorize`,
          token_endpoint: `${PATH_URL}/token`,
          registration_endpoint: `${PATH_URL}/register`,
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          response_types_supported: ["code"],
        };
        for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
          const answer = await send(s.socket, "GET", path);
          expect(answer.status).toBe(200);
          expect(json(answer)).toMatchObject(expected);
        }
      },
      { publicUrl: PATH_URL },
    );
  });

  it(`O136b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the OpenID configuration names its key set under the path`, async () => {
    await withStand(async (s) => expect(json(await send(s.socket, "GET", "/.well-known/openid-configuration")).jwks_uri).toBe(`${PATH_URL}/.well-known/jwks.json`), { publicUrl: PATH_URL });
  });

  it(`O136c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the OpenID configuration carries the subject types such a document requires`, async () => {
    await withStand(async (s) => expect(json(await send(s.socket, "GET", "/.well-known/openid-configuration")).subject_types_supported).toEqual(["public"]), { publicUrl: PATH_URL });
  });

  it(`O136d @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the OpenID configuration carries the ID-token signing algorithms such a document requires`, async () => {
    await withStand(async (s) => expect(json(await send(s.socket, "GET", "/.well-known/openid-configuration")).id_token_signing_alg_values_supported).toEqual(["RS256"]), { publicUrl: PATH_URL });
  });

  it(`O136e @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the key set under the path is an empty JWKS: no ID token is ever issued`, async () => {
    await withStand(
      async (s) => {
        const jwks = await send(s.socket, "GET", "/.well-known/jwks.json");
        expect(jwks.status).toBe(200);
        expect(json(jwks)).toEqual({ keys: [] });
      },
      { publicUrl: PATH_URL },
    );
  });

  it(`O137 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under an origin there is no OpenID configuration`, async () => {
    await withStand(async (s) => expect((await send(s.socket, "GET", "/.well-known/openid-configuration")).status).toBe(404));
  });

  it(`O137b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under an origin there is no key set`, async () => {
    await withStand(async (s) => expect((await send(s.socket, "GET", "/.well-known/jwks.json")).status).toBe(404));
  });

  it(`O137c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under an origin the metadata, the endpoint /mcp and its 401 are unchanged`, async () => {
    await withStand(async (s) => {
      expect(json(await send(s.socket, "GET", "/.well-known/oauth-protected-resource/mcp"))).toMatchObject({ resource: RESOURCE, authorization_servers: [PUBLIC_URL] });
      expect(json(await send(s.socket, "GET", "/.well-known/oauth-authorization-server"))).toMatchObject({ issuer: PUBLIC_URL, token_endpoint: `${PUBLIC_URL}/token` });
      const refused = await mcpCall(s, null);
      expect(refused.status).toBe(401);
      expect(refused.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${METADATA_URL}"`);
    });
  });

  it(`O138 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a client following the MCP discovery order connects through a proxy that removes the path, next to another service at the root`, async () => {
    await withStand(
      async (s) => {
        await withStrippingProxy(s.socket, "/mcp", async (proxy) => {
          const jsonBody = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
          const first = await proxy.fetch(PATH_URL, { method: "POST", body: INITIALIZE, headers: jsonBody });
          expect(first.status).toBe(401);
          const pointer = /resource_metadata="([^"]+)"/.exec(String(first.headers["www-authenticate"]));
          expect(pointer).not.toBeNull();
          const prm = json(await proxy.fetch(String(pointer?.[1])));
          expect(prm.resource).toBe(PATH_URL);
          const issuer = String((prm.authorization_servers as string[])[0]);
          let metadata: Record<string, unknown> | undefined;
          const statuses: number[] = [];
          for (const url of discoveryUrls(issuer)) {
            const answer = await proxy.fetch(url, { headers: { Accept: "application/json" } });
            statuses.push(answer.status);
            if (answer.status >= 400 && answer.status < 500) continue;
            expect(answer.status).toBe(200);
            metadata = json(answer);
            break;
          }
          expect(statuses).toEqual([404, 404, 200]);
          expect(metadata?.issuer).toBe(issuer);
          expect(metadata?.code_challenge_methods_supported).toEqual(["S256"]);
          const registered = await proxy.fetch(String(metadata?.registration_endpoint), {
            method: "POST",
            body: JSON.stringify({ redirect_uris: [CLAUDE_CALLBACK], client_name: "Claude" }),
            headers: { "Content-Type": "application/json" },
          });
          expect(registered.status).toBe(201);
          const clientId = String(json(registered).client_id);
          s.clock.t += 30_000;
          const { verifier, challenge } = pkce();
          const query = new URLSearchParams({ client_id: clientId, redirect_uri: CLAUDE_CALLBACK, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "st", resource: PATH_URL });
          const page = await proxy.fetch(`${String(metadata?.authorization_endpoint)}?${query.toString()}`);
          expect(page.status).toBe(200);
          const action = /<form method="post" action="([^"]+)"/.exec(page.body)?.[1];
          expect(action).toBe("/mcp/authorize/totp");
          const login = await proxy.fetch(`${PUBLIC_URL}${String(action)}`, {
            method: "POST",
            body: new URLSearchParams({ txn: txnOf(page), code: totp(s) }).toString(),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
          });
          expect(login.status).toBe(302);
          const code = codeOf(login).code;
          const tokens = await proxy.fetch(String(metadata?.token_endpoint), {
            method: "POST",
            body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CLAUDE_CALLBACK, resource: PATH_URL }).toString(),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
          });
          expect(tokens.status).toBe(200);
          const access = String(json(tokens).access_token);
          const served = await proxy.fetch(PATH_URL, { method: "POST", body: INITIALIZE, headers: { ...jsonBody, Authorization: `Bearer ${access}` } });
          expect(served.status).toBe(200);
          expect((json(served).result as { protocolVersion?: string }).protocolVersion).toBe("2025-06-18");
          // Nothing of this server was asked outside the path, except the two root locations the order tries first.
          expect(proxy.requests.filter((path) => !path.startsWith("/mcp"))).toEqual(["/.well-known/oauth-authorization-server/mcp", "/.well-known/openid-configuration/mcp"]);
        });
      },
      { publicUrl: PATH_URL },
    );
  });

  /** The login page of a fresh client, with a passkey enrolled so the page carries its script. */
  async function loginPageOf(s: Stand, resource = PATH_URL): Promise<Answer> {
    await enrol(s, new Authenticator());
    const page = await authorize(s, await register(s), { resource });
    expect(page.status).toBe(200);
    return page;
  }

  it(`O139 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the TOTP form posts under the path, and at the root under an origin`, async () => {
    await withStand(async (s) => expect((await authorize(s, await register(s), { resource: PATH_URL })).body).toContain(`<form method="post" action="/mcp/authorize/totp">`), { publicUrl: PATH_URL });
    await withStand(async (s) => expect((await authorize(s, await register(s))).body).toContain(`<form method="post" action="/authorize/totp">`));
  });

  it(`O139b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the passkey script gets the path as its base, and an empty base under an origin`, async () => {
    await withStand(async (s) => expect(cfgOf(await loginPageOf(s))).toMatchObject({ base: "/mcp" }), { publicUrl: PATH_URL });
    await withStand(async (s) => expect(cfgOf(await loginPageOf(s, RESOURCE))).toMatchObject({ base: "" }));
  });

  it(`O139c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the passkey script posts the assertion under its base`, async () => {
    await withStand(async (s) => expect((await loginPageOf(s)).body).toContain("fetch(cfg.base+'/authorize/passkey'"), { publicUrl: PATH_URL });
  });

  it(`O140 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a passkey enrolled on another port of the host signs in under the path: the origin is the public URL's origin`, async () => {
    const base = mkdtempSync(join(root, "p-"));
    const dir = ensureStateDir(join(base, "auth"));
    const authenticator = new Authenticator();
    await withStand(
      async (s) => {
        expect((await enrol(s, authenticator, { origin: "https://mcp.example.test:8443" })).status).toBe(200);
      },
      { publicUrl: "https://mcp.example.test:8443", dir },
    );
    await withStand(
      async (s) => {
        const clientId = await register(s);
        const signIn = async (origin: string): Promise<Answer> => {
          const page = await authorize(s, clientId, { resource: PATH_URL });
          const cfg = cfgOf(page);
          expect(cfg.rpId).toBe(RP_ID);
          return postJson(s, "/authorize/passkey", { txn: cfg.txn, ...authenticator.assertion(cfg.challenge, { origin }) });
        };
        expect((await signIn("https://mcp.example.test:8443")).status).toBe(401);
        expect((await signIn(PATH_URL)).status).toBe(401);
        const ok = await signIn("https://mcp.example.test");
        expect(ok.status).toBe(200);
        expect(String(json(ok).redirect)).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/);
      },
      { publicUrl: PATH_URL, dir },
    );
  });

  /** A one-time enrolment link printed for the public URL with a path. */
  function pathLink(s: Stand, publicUrl = PATH_URL): URL {
    s.io.lines.length = 0;
    passkeyLink({ authState: s.dir, publicUrl }, s.io);
    return new URL(s.io.lines.join("").trim());
  }

  it(`O141 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path the enrolment link points under the path`, async () => {
    await withStand(
      async (s) => {
        const link = pathLink(s);
        expect(`${link.origin}${link.pathname}`).toBe(`${PATH_URL}/enrol`);
        expect(link.hash).toMatch(/^#t=[A-Za-z0-9_-]{43}$/);
      },
      { publicUrl: PATH_URL },
    );
  });

  it(`O141b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path the enrolment page gets the path as its base`, async () => {
    await withStand(async (s) => expect((await send(s.socket, "GET", "/enrol")).body).toContain(`const cfg={"base":"/mcp"};`), { publicUrl: PATH_URL });
  });

  it(`O141c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the enrolment script asks for options under its base`, async () => {
    await withStand(async (s) => expect((await send(s.socket, "GET", "/enrol")).body).toContain("post(cfg.base+'/enrol/options'"), { publicUrl: PATH_URL });
  });

  it(`O141d @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c the enrolment script posts the passkey under its base`, async () => {
    await withStand(async (s) => expect((await send(s.socket, "GET", "/enrol")).body).toContain("post(cfg.base+'/enrol',"), { publicUrl: PATH_URL });
  });

  it(`O141e @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path enrolment checks the origin of the public URL, not the URL with its path`, async () => {
    await withStand(
      async (s) => {
        const t = (link: URL): string => link.hash.slice("#t=".length);
        expect((await enrol(s, new Authenticator(), { origin: PATH_URL }, t(pathLink(s)))).status).toBe(400);
        expect((await enrol(s, new Authenticator(), { origin: PUBLIC_URL }, t(pathLink(s)))).status).toBe(200);
      },
      { publicUrl: PATH_URL },
    );
  });

  it(`O142 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path the token endpoint binds tokens to the public URL; another resource is refused`, async () => {
    await withStand(
      async (s) => {
        const clientId = await register(s);
        const { code, verifier } = await codeFor(s, clientId);
        const refused = await exchange(s, { code, verifier, clientId }, { resource: `${PATH_URL}/mcp` });
        expect(refused.status).toBe(400);
        const second = await codeFor(s, clientId);
        const answer = await exchange(s, { code: second.code, verifier: second.verifier, clientId }, { resource: PATH_URL });
        expect(answer.status).toBe(200);
        expect((await pathMcpCall(s, String(json(answer).access_token))).status).toBe(200);
      },
      { publicUrl: PATH_URL },
    );
  });

  /** A path other than /mcp: what the origin layout's suffix cannot imitate. */
  const OTHER_URL = `${PUBLIC_URL}/exo/v1`;

  it(`O143 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a path other than /mcp is the resource: its metadata names it and tokens are bound to it, not to <origin>/mcp`, async () => {
    await withStand(
      async (s) => {
        expect(json(await send(s.socket, "GET", "/.well-known/oauth-protected-resource")).resource).toBe(OTHER_URL);
        expect((await pathMcpCall(s, s.store.issueTokens("c", OTHER_URL).accessToken)).status).toBe(200);
        expect((await pathMcpCall(s, s.store.issueTokens("c", RESOURCE).accessToken)).status).toBe(401);
      },
      { publicUrl: OTHER_URL },
    );
  });

  it(`O143b @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a path other than /mcp is the issuer: the 401, the authorization servers and every endpoint carry it`, async () => {
    await withStand(
      async (s) => {
        expect((await pathMcpCall(s, null)).headers["www-authenticate"]).toBe(`Bearer resource_metadata="${OTHER_URL}/.well-known/oauth-protected-resource"`);
        expect(json(await send(s.socket, "GET", "/.well-known/oauth-protected-resource")).authorization_servers).toEqual([OTHER_URL]);
        expect(json(await send(s.socket, "GET", "/.well-known/openid-configuration"))).toMatchObject({ issuer: OTHER_URL, authorization_endpoint: `${OTHER_URL}/authorize`, token_endpoint: `${OTHER_URL}/token` });
      },
      { publicUrl: OTHER_URL },
    );
  });

  it(`O143c @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a path other than /mcp is the base of the passkey script`, async () => {
    await withStand(async (s) => expect(cfgOf(await loginPageOf(s, OTHER_URL))).toMatchObject({ base: "/exo/v1" }), { publicUrl: OTHER_URL });
  });

  it(`O143d @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a path other than /mcp is where the TOTP form posts`, async () => {
    await withStand(async (s) => expect((await authorize(s, await register(s), { resource: OTHER_URL })).body).toContain(`<form method="post" action="/exo/v1/authorize/totp">`), { publicUrl: OTHER_URL });
  });

  it(`O143e @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a path other than /mcp is the base of the enrolment page`, async () => {
    await withStand(async (s) => expect((await send(s.socket, "GET", "/enrol")).body).toContain(`const cfg={"base":"/exo/v1"};`), { publicUrl: OTHER_URL });
  });

  it(`O143f @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a path other than /mcp is where the enrolment link points`, async () => {
    await withStand(
      async (s) => {
        const link = pathLink(s, OTHER_URL);
        expect(`${link.origin}${link.pathname}`).toBe(`${OTHER_URL}/enrol`);
      },
      { publicUrl: OTHER_URL },
    );
  });

  /** A fresh authorisation code via TOTP whose authorization request names `resource`. */
  async function codeUnder(s: Stand, clientId: string, resource: string): Promise<{ code: string; verifier: string }> {
    s.clock.t += 30_000;
    const { verifier, challenge } = pkce();
    const answer = await loginTotp(s, txnOf(await authorize(s, clientId, { challenge, resource })), totp(s));
    expect(answer.status).toBe(302);
    return { code: codeOf(answer).code, verifier };
  }

  it(`O143g @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path other than /mcp the token endpoint exchanges a code for the public URL and refuses <origin>/mcp`, async () => {
    await withStand(
      async (s) => {
        const clientId = await register(s);
        const first = await codeUnder(s, clientId, OTHER_URL);
        expect((await exchange(s, { ...first, clientId }, { resource: RESOURCE })).status).toBe(400);
        const second = await codeUnder(s, clientId, OTHER_URL);
        expect((await exchange(s, { ...second, clientId }, { resource: OTHER_URL })).status).toBe(200);
      },
      { publicUrl: OTHER_URL },
    );
  });

  it(`O143h @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path other than /mcp the access token from the token endpoint is served at the endpoint`, async () => {
    await withStand(
      async (s) => {
        const clientId = await register(s);
        const answer = await exchange(s, { ...(await codeUnder(s, clientId, OTHER_URL)), clientId }, { resource: OTHER_URL });
        expect(answer.status).toBe(200);
        expect((await pathMcpCall(s, String(json(answer).access_token))).status).toBe(200);
      },
      { publicUrl: OTHER_URL },
    );
  });

  it(`O143i @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path other than /mcp a refresh grant naming the public URL rotates the refresh token`, async () => {
    await withStand(
      async (s) => {
        const clientId = await register(s);
        const answer = await exchange(s, { ...(await codeUnder(s, clientId, OTHER_URL)), clientId }, { resource: OTHER_URL });
        const refreshed = await refreshGrant(s, String(json(answer).refresh_token), clientId, { resource: OTHER_URL });
        expect(refreshed.status).toBe(200);
        expect(String(json(refreshed).refresh_token)).not.toBe(String(json(answer).refresh_token));
      },
      { publicUrl: OTHER_URL },
    );
  });

  it(`O143j @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path other than /mcp a passkey enrolled at the origin signs in with the origin`, async () => {
    await withStand(
      async (s) => {
        const authenticator = new Authenticator();
        expect((await enrol(s, authenticator, { origin: PUBLIC_URL })).status).toBe(200);
        const cfg = cfgOf(await authorize(s, await register(s), { resource: OTHER_URL }));
        expect((await postJson(s, "/authorize/passkey", { txn: cfg.txn, ...authenticator.assertion(cfg.challenge, { origin: PUBLIC_URL }) })).status).toBe(200);
      },
      { publicUrl: OTHER_URL },
    );
  });

  it(`O143k @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path other than /mcp the RFC 8414 metadata names the registration endpoint under the path`, async () => {
    await withStand(async (s) => expect(json(await send(s.socket, "GET", "/.well-known/oauth-authorization-server")).registration_endpoint).toBe(`${OTHER_URL}/register`), { publicUrl: OTHER_URL });
  });

  it(`O143m @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path other than /mcp the OpenID form — the document a client under a path reads (O138) — names the registration endpoint under the path`, async () => {
    await withStand(async (s) => expect(json(await send(s.socket, "GET", "/.well-known/openid-configuration")).registration_endpoint).toBe(`${OTHER_URL}/register`), { publicUrl: OTHER_URL });
  });

  it(`O143l @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c under a path other than /mcp the key set is under the path`, async () => {
    await withStand(async (s) => expect(json(await send(s.socket, "GET", "/.well-known/openid-configuration")).jwks_uri).toBe(`${OTHER_URL}/.well-known/jwks.json`), { publicUrl: OTHER_URL });
  });

  it(`O144 @req:4153eb29-8cab-4a31-b516-0cc0b9e4727c a resource with a trailing slash is another resource: the authorization request and the token request refuse it`, async () => {
    await withStand(
      async (s) => {
        const clientId = await register(s);
        const refused = await authorize(s, clientId, { resource: `${PATH_URL}/` });
        expect(refused.status).toBe(302);
        expect(new URL(String(refused.headers.location)).searchParams.get("error")).toBe("invalid_target");
        const { code, verifier } = await codeFor(s, clientId);
        expect((await exchange(s, { code, verifier, clientId }, { resource: `${PATH_URL}/` })).status).toBe(400);
      },
      { publicUrl: PATH_URL },
    );
  });
});
