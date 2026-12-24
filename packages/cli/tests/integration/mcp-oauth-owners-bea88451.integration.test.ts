/**
 * Requirement bea88451 — `exocortex mcp --http` serves several owners and
 * profiles: the profile comes from the request path, the owner from the
 * credential that signed in, sensitive profiles end a session 24 hours after
 * the sign-in, and records written before keep working as the legacy owner's
 * legacy profile.
 *
 * The whole HTTP mode runs for real (the OAuth router in front of the MCP
 * transport on a unix socket, the state and access.json in a temp directory);
 * the wrapped CLI is a fake runner, the clock is injected, passkeys are a
 * software authenticator over `node:crypto` (as in the suite of req 4153eb29).
 *
 * Axis ids come first in every title (the mutant driver keys on them).
 */
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, symlinkSync, chmodSync } from "fs";
import { join } from "path";
import { request } from "http";
import { EventEmitter } from "events";
import { execFileSync, spawn } from "child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, type JsonWebKey } from "crypto";

import { McpServer } from "../../src/mcp/McpServer.js";
import { createMcpHttpHandler, listenOnSocket } from "../../src/mcp/httpTransport.js";
import { OAuthServer, createOAuthRouter, CLAUDE_CALLBACK, type McpRequestHandler } from "../../src/mcp/oauth/authServer.js";
import { AuthStore, ensureStateDir, ACCESS_TOKEN_TTL_MS, REFRESH_REPLAY_WINDOW_MS, SENSITIVE_SESSION_MS, STATE_FILES } from "../../src/mcp/oauth/authState.js";
import { AccessPolicyError, parseAccessPolicy } from "../../src/mcp/oauth/accessPolicy.js";
import { base32Decode, hotp, totpStep } from "../../src/mcp/oauth/crypto.js";
import { listTokens, passkeyLink, showAccess, totpEnrol, type McpAuthIo } from "../../src/commands/mcp-auth.js";
import { startHttpMode } from "../../src/commands/mcp.js";

const REQ = "bea88451-7536-4a91-88b1-3c89cabf3d2c";
void REQ;

const PUBLIC_URL = "https://mcp.example.test";
const RP_ID = "mcp.example.test";
const T0 = Date.parse("2026-12-24T12:00:10Z");
const MINUTE = 60_000;

/** The resource of a realm: the legacy one without a profile. */
const resourceOf = (profile?: string, base = PUBLIC_URL): string => (profile === undefined ? `${base}/mcp` : `${base}/p/${profile}/mcp`);
const prefixOf = (profile?: string): string => (profile === undefined ? "" : `/p/${profile}`);

const POLICY = {
  version: 1,
  owners: { andrey: { name: "Andrey" }, olya: { name: "Olya" } },
  profiles: {
    personal: { owners: ["andrey"], sensitive: false },
    dev: { owners: ["andrey"], sensitive: true },
    family: { owners: ["andrey", "olya"], sensitive: true },
  },
  legacy: { owner: "andrey", profile: "personal" },
};

type Policy = typeof POLICY;
const clone = (policy: Policy): Policy => JSON.parse(JSON.stringify(policy)) as Policy;

let root: string;

beforeAll(() => {
  root = mkdtempSync(join("/tmp", "mw-"));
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
  profileCalls: string[];
  io: McpAuthIo & { lines: string[]; errLines: string[] };
  publicUrl: string;
}

function writePolicy(dir: string, policy: unknown): void {
  writeFileSync(join(dir, STATE_FILES.access), typeof policy === "string" ? policy : JSON.stringify(policy), { mode: 0o600 });
}

async function withStand<T>(
  fn: (s: Stand) => Promise<T>,
  options: { policy?: unknown | null; totp?: boolean; publicUrl?: string; profileHandler?: boolean } = {},
): Promise<T> {
  const base = mkdtempSync(join(root, "s-"));
  const dir = ensureStateDir(join(base, "auth"));
  if (options.policy !== null) writePolicy(dir, options.policy ?? POLICY);
  const clock = { t: T0 };
  const now = (): number => clock.t;
  const store = new AuthStore(dir, now);
  const publicUrl = options.publicUrl ?? PUBLIC_URL;
  const oauth = new OAuthServer({ publicUrl, store, now, onError: () => undefined });
  const calls: string[][] = [];
  const mcp = new McpServer({
    runCli: async (args) => {
      calls.push([...args]);
      return { stdout: "{}", stderr: "", exitCode: 0 };
    },
    version: "t",
    readOnly: { vault: base, log: () => undefined },
  });
  const profileCalls: string[] = [];
  const profileHandler =
    options.profileHandler === true
      ? (profile: string): McpRequestHandler => async (req, res) => {
          req.resume();
          profileCalls.push(profile);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ profile }));
        }
      : undefined;
  const socket = join(base, "s.sock");
  const listening = await listenOnSocket(createOAuthRouter(createMcpHttpHandler(mcp), oauth, profileHandler), socket);
  const lines: string[] = [];
  const errLines: string[] = [];
  const io = { lines, errLines, out: (text: string) => void lines.push(text), err: (text: string) => void errLines.push(text), now };
  if (options.totp !== false) totpEnrol({ authState: dir }, io);
  try {
    return await fn({ socket, dir, store, clock, calls, profileCalls, io, publicUrl });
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

const TOOL_CALL = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { text: "a" } } });

/** Call the MCP endpoint of a realm (the legacy one without a profile). */
function mcpCall(s: Stand, token: string | null, profile?: string): Promise<Answer> {
  const path = profile === undefined ? "/mcp" : `/p/${profile}/mcp`;
  return send(s.socket, "POST", path, TOOL_CALL, token === null ? { "Content-Type": "application/json" } : { "Content-Type": "application/json", Authorization: `Bearer ${token}` });
}

const json = (answer: Answer): Record<string, unknown> => JSON.parse(answer.body) as Record<string, unknown>;

// ------------------------------------------------------------------ OAuth flow helpers

async function register(s: Stand, profile?: string): Promise<string> {
  const answer = await postJson(s, `${prefixOf(profile)}/register`, { redirect_uris: [CLAUDE_CALLBACK], client_name: "Test client" });
  expect(answer.status).toBe(201);
  return String(json(answer).client_id);
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorize(s: Stand, clientId: string, options: { profile?: string; resource?: string | null; challenge?: string } = {}): Promise<Answer> {
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: CLAUDE_CALLBACK, response_type: "code", code_challenge_method: "S256", state: "st-1" });
  params.set("code_challenge", options.challenge ?? pkce().challenge);
  const resource = options.resource === undefined ? resourceOf(options.profile, s.publicUrl) : options.resource;
  if (resource !== null) params.set("resource", resource);
  return send(s.socket, "GET", `${prefixOf(options.profile)}/authorize?${params.toString()}`);
}

function txnOf(page: Answer): string {
  const match = /name="txn" value="([^"]+)"/.exec(page.body);
  if (match === null) throw new Error(`no login form in: ${page.status} ${page.body.slice(0, 300)}`);
  return match[1];
}

function cfgOf(page: Answer): Record<string, unknown> {
  const match = /const cfg=(\{.*?\});/.exec(page.body);
  if (match === null) throw new Error("no passkey config in the page");
  return JSON.parse(match[1]) as Record<string, unknown>;
}

function totp(s: Stand): string {
  const secret = base32Decode((JSON.parse(readFileSync(join(s.dir, STATE_FILES.totp), "utf8")) as { secret: string }).secret);
  return hotp(secret, totpStep(s.clock.t));
}

function loginTotp(s: Stand, txn: string, code: string, profile?: string): Promise<Answer> {
  return postForm(s, `${prefixOf(profile)}/authorize/totp`, { txn, code });
}

function codeOf(answer: Answer): string {
  return new URL(String(answer.headers.location)).searchParams.get("code") ?? "";
}

/** A fresh code via TOTP at a realm; the clock moves one step first so codes are never replayed. */
async function codeFor(s: Stand, clientId: string, profile?: string): Promise<{ code: string; verifier: string }> {
  s.clock.t += 30_000;
  const { verifier, challenge } = pkce();
  const page = await authorize(s, clientId, { profile, challenge });
  const answer = await loginTotp(s, txnOf(page), totp(s), profile);
  expect(answer.status).toBe(302);
  return { code: codeOf(answer), verifier };
}

function exchange(s: Stand, params: { code: string; verifier: string; clientId: string }, options: { profile?: string; resource?: string } = {}): Promise<Answer> {
  return postForm(s, `${prefixOf(options.profile)}/token`, {
    grant_type: "authorization_code",
    code: params.code,
    code_verifier: params.verifier,
    client_id: params.clientId,
    redirect_uri: CLAUDE_CALLBACK,
    resource: options.resource ?? resourceOf(options.profile, s.publicUrl),
  });
}

interface Tokens {
  access: string;
  refresh: string;
  clientId: string;
  expiresIn: number;
  signedInAt: number;
}

/** Tokens of a new family at a realm, signed in by TOTP. */
async function tokensFor(s: Stand, profile?: string, clientId?: string): Promise<Tokens> {
  const client = clientId ?? (await register(s));
  const { code, verifier } = await codeFor(s, client, profile);
  const signedInAt = s.clock.t;
  const answer = await exchange(s, { code, verifier, clientId: client }, { profile });
  expect(answer.status).toBe(200);
  const body = json(answer);
  return { access: String(body.access_token), refresh: String(body.refresh_token), clientId: client, expiresIn: Number(body.expires_in), signedInAt };
}

function refreshGrant(s: Stand, refresh: string, clientId: string, profile?: string): Promise<Answer> {
  return postForm(s, `${prefixOf(profile)}/token`, { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId });
}

/** Refresh and return the new pair (the answer must be 200). */
async function rotate(s: Stand, tokens: Tokens, profile?: string): Promise<Tokens> {
  const answer = await refreshGrant(s, tokens.refresh, tokens.clientId, profile);
  expect(answer.status).toBe(200);
  const body = json(answer);
  return { ...tokens, access: String(body.access_token), refresh: String(body.refresh_token), expiresIn: Number(body.expires_in) };
}

function tokenFile(s: Stand): { families: Record<string, Record<string, unknown>>; access: Record<string, Record<string, unknown>> } {
  if (!existsSync(join(s.dir, STATE_FILES.tokens))) return { families: {}, access: {} };
  return JSON.parse(readFileSync(join(s.dir, STATE_FILES.tokens), "utf8")) as { families: Record<string, Record<string, unknown>>; access: Record<string, Record<string, unknown>> };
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

class Authenticator {
  private readonly keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  readonly id = randomBytes(16);
  count = 0;

  private clientData(type: string, challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  attestation(challenge: string, origin = PUBLIC_URL): { clientDataJSON: string; attestationObject: string } {
    const jwk = this.keys.publicKey.export({ format: "jwk" }) as JsonWebKey;
    const cose = cbor(
      new Map<number, unknown>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(String(jwk.x), "base64url")],
        [-3, Buffer.from(String(jwk.y), "base64url")],
      ]),
    );
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.id.length);
    const authData = Buffer.concat([createHash("sha256").update(RP_ID).digest(), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), idLength, this.id, cose]);
    return {
      clientDataJSON: this.clientData("webauthn.create", challenge, origin).toString("base64url"),
      attestationObject: cbor({ fmt: "none", attStmt: new Map(), authData }).toString("base64url"),
    };
  }

  assertion(challenge: string, origin = PUBLIC_URL): { id: string; clientDataJSON: string; authenticatorData: string; signature: string } {
    this.count += 1;
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.count);
    const authData = Buffer.concat([createHash("sha256").update(RP_ID).digest(), Buffer.from([0x05]), counter]);
    const clientData = this.clientData("webauthn.get", challenge, origin);
    const signature = sign("sha256", Buffer.concat([authData, createHash("sha256").update(clientData).digest()]), this.keys.privateKey);
    return {
      id: this.id.toString("base64url"),
      clientDataJSON: clientData.toString("base64url"),
      authenticatorData: authData.toString("base64url"),
      signature: signature.toString("base64url"),
    };
  }
}

function enrolmentToken(s: Stand, owner?: string): string {
  s.io.lines.length = 0;
  passkeyLink({ authState: s.dir, publicUrl: s.publicUrl, owner }, s.io);
  const match = /\/enrol#t=([A-Za-z0-9_-]+)/.exec(s.io.lines.join(""));
  if (match === null) throw new Error(`no enrolment link in: ${s.io.lines.join("")}`);
  return match[1];
}

async function enrol(s: Stand, authenticator: Authenticator, owner?: string, token?: string): Promise<Answer> {
  const t = token ?? enrolmentToken(s, owner);
  const optionsAnswer = await postJson(s, "/enrol/options", { t });
  if (optionsAnswer.status !== 200) return optionsAnswer;
  return postJson(s, "/enrol", { t, ...authenticator.attestation(String(json(optionsAnswer).challenge)) });
}

/** A passkey sign-in at a realm; the challenge comes from the realm's login page. */
async function passkeyLogin(s: Stand, authenticator: Authenticator, clientId: string, profile?: string, challenge?: string): Promise<Answer> {
  const page = await authorize(s, clientId, { profile, challenge });
  const cfg = cfgOf(page);
  return postJson(s, `${prefixOf(profile)}/authorize/passkey`, { txn: cfg.txn, ...authenticator.assertion(String(cfg.challenge)) });
}

/** Tokens of a new family at a realm, signed in by a passkey. */
async function passkeyTokens(s: Stand, authenticator: Authenticator, profile?: string): Promise<Tokens> {
  const client = await register(s);
  s.clock.t += 30_000;
  const { verifier, challenge } = pkce();
  const answer = await passkeyLogin(s, authenticator, client, profile, challenge);
  expect(answer.status).toBe(200);
  const code = new URL(String(json(answer).redirect)).searchParams.get("code") ?? "";
  const signedInAt = s.clock.t;
  const exchanged = await exchange(s, { code, verifier, clientId: client }, { profile });
  expect(exchanged.status).toBe(200);
  const body = json(exchanged);
  return { access: String(body.access_token), refresh: String(body.refresh_token), clientId: client, expiresIn: Number(body.expires_in), signedInAt };
}

function journal(s: Stand): Array<Record<string, unknown>> {
  const path = join(s.dir, STATE_FILES.journal);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** sha256 of every file of the auth state. */
function digests(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    if (name === STATE_FILES.serverLock) continue;
    out[name] = createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
  }
  return out;
}

// ================================================================== without a policy

describe("mcp --http OAuth owners — without an access policy nothing changes", () => {
  it(`P1 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c without access.json a client signs in and calls /mcp as before, and the records carry no owner or profile`, async () => {
    await withStand(
      async (s) => {
        const tokens = await tokensFor(s);
        expect(tokens.expiresIn).toBe(ACCESS_TOKEN_TTL_MS / 1000);
        expect((await mcpCall(s, tokens.access)).status).toBe(200);
        const next = await rotate(s, tokens);
        expect((await mcpCall(s, next.access)).status).toBe(200);
        for (const family of Object.values(tokenFile(s).families)) {
          expect(Object.keys(family).sort()).toEqual(["client", "createdAt", "resource", "revoked"]);
        }
        expect(Object.keys(JSON.parse(readFileSync(join(s.dir, STATE_FILES.totp), "utf8")) as object).sort()).toEqual(["createdAt", "id", "secret"]);
        for (const line of journal(s)) {
          expect(line.profile).toBeUndefined();
          expect(line.owner).toBeUndefined();
        }
      },
      { policy: null },
    );
  });

  it(`P1b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c without access.json no path under /p/ is served, the root documents of a profile neither`, async () => {
    await withStand(
      async (s) => {
        const tokens = await tokensFor(s);
        for (const path of ["/p/personal/mcp", "/p/personal/.well-known/oauth-protected-resource", "/p/personal/authorize", "/.well-known/oauth-authorization-server/p/personal", "/.well-known/oauth-protected-resource/p/personal/mcp"]) {
          expect((await send(s.socket, "GET", path, undefined, { Authorization: `Bearer ${tokens.access}` })).status).toBe(404);
        }
        expect((await mcpCall(s, tokens.access, "personal")).status).toBe(404);
        expect(s.calls).toHaveLength(0);
      },
      { policy: null },
    );
  });
});

// ================================================================== realms

describe("mcp --http OAuth owners — a profile is a realm of its own under its path", () => {
  it(`P2 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the protected-resource metadata of /p/dev names <public-url>/p/dev/mcp and the authorization server <public-url>/p/dev`, async () => {
    await withStand(async (s) => {
      for (const path of ["/p/dev/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/p/dev/mcp"]) {
        const doc = json(await send(s.socket, "GET", path));
        expect(doc.resource).toBe(`${PUBLIC_URL}/p/dev/mcp`);
        expect(doc.authorization_servers).toEqual([`${PUBLIC_URL}/p/dev`]);
      }
      const challenge = (await mcpCall(s, null, "dev")).headers["www-authenticate"];
      expect(challenge).toBe(`Bearer resource_metadata="${PUBLIC_URL}/p/dev/.well-known/oauth-protected-resource"`);
    });
  });

  it(`P2f @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the protected-resource metadata of a profile names it in resource_name; the legacy one does not`, async () => {
    await withStand(async (s) => {
      expect(json(await send(s.socket, "GET", "/p/dev/.well-known/oauth-protected-resource")).resource_name).toBe("Exocortex: dev (read-only)");
      expect(json(await send(s.socket, "GET", "/.well-known/oauth-protected-resource")).resource_name).toBe("Exocortex (read-only)");
    });
  });

  it(`P2b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the authorization-server metadata of /p/dev names endpoints under /p/dev, also at the path-inserted root document`, async () => {
    await withStand(async (s) => {
      for (const path of ["/p/dev/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/p/dev"]) {
        const doc = json(await send(s.socket, "GET", path));
        expect(doc.issuer).toBe(`${PUBLIC_URL}/p/dev`);
        expect(doc.authorization_endpoint).toBe(`${PUBLIC_URL}/p/dev/authorize`);
        expect(doc.token_endpoint).toBe(`${PUBLIC_URL}/p/dev/token`);
        expect(doc.registration_endpoint).toBe(`${PUBLIC_URL}/p/dev/register`);
      }
      // The legacy realm keeps its own documents.
      expect(json(await send(s.socket, "GET", "/.well-known/oauth-authorization-server")).issuer).toBe(PUBLIC_URL);
      expect(json(await send(s.socket, "GET", "/.well-known/oauth-protected-resource")).resource).toBe(`${PUBLIC_URL}/mcp`);
    });
  });

  it(`P2c @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a profile that is not in the policy, or a malformed one, is 404`, async () => {
    await withStand(async (s) => {
      for (const path of ["/p/nope/.well-known/oauth-protected-resource", "/p/nope/mcp", "/.well-known/oauth-authorization-server/p/nope", "/p/DEV/mcp", "/p//mcp", "/p/dev", "/p/dev/"]) {
        expect((await send(s.socket, "GET", path)).status).toBe(404);
      }
    });
  });

  it(`P2g @req:bea88451-7536-4a91-88b1-3c89cabf3d2c enrolment lives at the legacy address only: /p/dev/enrol and /p/dev/enrol/options are 404`, async () => {
    await withStand(async (s) => {
      expect((await send(s.socket, "GET", "/enrol")).status).toBe(200);
      expect((await send(s.socket, "GET", "/p/dev/enrol")).status).toBe(404);
      expect((await postJson(s, "/p/dev/enrol/options", { t: enrolmentToken(s) })).status).toBe(404);
    });
  });

  it(`P2d @req:bea88451-7536-4a91-88b1-3c89cabf3d2c under a public URL with a path a profile realm lives under it: its own OpenID document, no root documents`, async () => {
    const base = "https://host.example.test/mcp";
    await withStand(
      async (s) => {
        const prm = json(await send(s.socket, "GET", "/p/dev/.well-known/oauth-protected-resource"));
        expect(prm.resource).toBe(`${base}/p/dev/mcp`);
        expect(json(await send(s.socket, "GET", "/p/dev/.well-known/openid-configuration")).issuer).toBe(`${base}/p/dev`);
        expect((await send(s.socket, "GET", "/.well-known/oauth-authorization-server/p/dev")).status).toBe(404);
        const tokens = await tokensFor(s, "personal");
        expect((await mcpCall(s, tokens.access, "personal")).status).toBe(200);
      },
      { publicUrl: base },
    );
  });

  it(`P2e @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a client registered once signs in at every realm`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s, "dev");
      expect((await tokensFor(s, "personal", clientId)).access).not.toBe("");
      expect((await tokensFor(s, undefined, clientId)).access).not.toBe("");
    });
  });
});

// ================================================================== profile from the path

describe("mcp --http OAuth owners — the profile comes from the path", () => {
  it(`P3 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a sign-in opened at /p/family and completed by code at /p/personal gets no code`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const txn = txnOf(await authorize(s, clientId, { profile: "family" }));
      const answer = await loginTotp(s, txn, totp(s), "personal");
      expect(answer.status).toBe(400);
      expect(answer.body).toContain("invalid_grant");
      expect(answer.headers.location).toBeUndefined();
      // The same handle still completes at its own realm.
      expect((await loginTotp(s, txn, totp(s), "family")).status).toBe(302);
    });
  });

  it(`P3b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a sign-in opened at /p/family and completed by passkey at /p/personal gets no code`, async () => {
    await withStand(async (s) => {
      const authenticator = new Authenticator();
      expect((await enrol(s, authenticator)).status).toBe(200);
      const clientId = await register(s);
      const cfg = cfgOf(await authorize(s, clientId, { profile: "family" }));
      const answer = await postJson(s, "/p/personal/authorize/passkey", { txn: cfg.txn, ...authenticator.assertion(String(cfg.challenge)) });
      expect(answer.status).toBe(400);
      expect(String(json(answer).error)).toContain("invalid_grant");
      expect(json(answer).redirect).toBeUndefined();
    });
  });

  it(`P3c @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a code issued at /p/family is invalid_grant at /p/personal and at the legacy address`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      for (const target of ["personal", undefined]) {
        const { code, verifier } = await codeFor(s, clientId, "family");
        const answer = await exchange(s, { code, verifier, clientId }, { profile: target, resource: resourceOf(target) });
        expect(answer.status).toBe(400);
        expect(json(answer).error).toBe("invalid_grant");
      }
      expect(tokenFile(s).families).toEqual({});
    });
  });

  it(`P3d @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a resource parameter naming /p/personal at /p/family/authorize is invalid_target`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      for (const resource of [resourceOf("personal"), resourceOf()]) {
        const answer = await authorize(s, clientId, { profile: "family", resource });
        expect(answer.status).toBe(302);
        expect(new URL(String(answer.headers.location)).searchParams.get("error")).toBe("invalid_target");
      }
    });
  });

  it(`P3e @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a resource parameter naming /p/personal at /p/family/token is invalid_target and issues nothing`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId, "family");
      const answer = await exchange(s, { code, verifier, clientId }, { profile: "family", resource: resourceOf("personal") });
      expect(answer.status).toBe(400);
      expect(json(answer).error).toBe("invalid_target");
      expect(tokenFile(s).families).toEqual({});
    });
  });

  it(`P3f @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a token issued at /p/family is 401 on /p/personal/mcp and /mcp, and its refresh is invalid_grant there`, async () => {
    await withStand(async (s) => {
      const tokens = await tokensFor(s, "family");
      expect((await mcpCall(s, tokens.access, "personal")).status).toBe(401);
      expect((await mcpCall(s, tokens.access)).status).toBe(401);
      for (const target of ["personal", undefined]) {
        const answer = await refreshGrant(s, tokens.refresh, tokens.clientId, target);
        expect(answer.status).toBe(400);
        expect(json(answer).error).toBe("invalid_grant");
      }
      // At its own realm it is accepted: the profile is not served by this process (503), but the token passed.
      expect((await mcpCall(s, tokens.access, "family")).status).toBe(503);
      expect(s.calls).toHaveLength(0);
    });
  });

  it(`P3g @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the legacy profile at two addresses: a token of one is not accepted at the other`, async () => {
    await withStand(async (s) => {
      const legacy = await tokensFor(s);
      const path = await tokensFor(s, "personal");
      expect((await mcpCall(s, legacy.access)).status).toBe(200);
      expect((await mcpCall(s, path.access, "personal")).status).toBe(200);
      expect((await mcpCall(s, legacy.access, "personal")).status).toBe(401);
      expect((await mcpCall(s, path.access)).status).toBe(401);
      expect(s.calls).toHaveLength(2);
    });
  });
});

// ================================================================== owner from the credential

describe("mcp --http OAuth owners — the owner comes from the credential that signed in", () => {
  it(`P4 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c olya's passkey at a profile admitting only andrey gets no code; at one admitting her the family is hers`, async () => {
    await withStand(async (s) => {
      const olya = new Authenticator();
      expect((await enrol(s, olya, "olya")).status).toBe(200);
      const clientId = await register(s);
      const refused = await passkeyLogin(s, olya, clientId, "dev");
      expect(refused.status).toBe(401);
      expect(json(refused).redirect).toBeUndefined();
      const tokens = await passkeyTokens(s, olya, "family");
      expect((await mcpCall(s, tokens.access, "family")).status).toBe(503);
      const families = Object.values(tokenFile(s).families);
      expect(families).toHaveLength(1);
      expect(families[0].owner).toBe("olya");
      expect(families[0].profile).toBe("family");
    });
  });

  it(`P4b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c removing olya from a profile stops her access token there`, async () => {
    await withStand(async (s) => {
      const olya = new Authenticator();
      await enrol(s, olya, "olya");
      const tokens = await passkeyTokens(s, olya, "family");
      expect((await mcpCall(s, tokens.access, "family")).status).toBe(503);
      const policy = clone(POLICY);
      policy.profiles.family.owners = ["andrey"];
      writePolicy(s.dir, policy);
      expect((await mcpCall(s, tokens.access, "family")).status).toBe(401);
    });
  });

  it(`P4c @req:bea88451-7536-4a91-88b1-3c89cabf3d2c removing olya from a profile stops her refresh there`, async () => {
    await withStand(async (s) => {
      const olya = new Authenticator();
      await enrol(s, olya, "olya");
      const tokens = await passkeyTokens(s, olya, "family");
      const policy = clone(POLICY);
      policy.profiles.family.owners = ["andrey"];
      writePolicy(s.dir, policy);
      const answer = await refreshGrant(s, tokens.refresh, tokens.clientId, "family");
      expect(answer.status).toBe(400);
      expect(json(answer).error).toBe("invalid_grant");
      // Put back, the family refreshes again: the refusal did not revoke it.
      writePolicy(s.dir, POLICY);
      expect((await refreshGrant(s, tokens.refresh, tokens.clientId, "family")).status).toBe(200);
    });
  });

  it(`P4d @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a code of olya's TOTP secret posted at a profile admitting only andrey is refused before the code is checked`, async () => {
    await withStand(
      async (s) => {
        totpEnrol({ authState: s.dir, owner: "olya" }, s.io);
        expect((JSON.parse(readFileSync(join(s.dir, STATE_FILES.totp), "utf8")) as { owner?: string }).owner).toBe("olya");
        // A passkey of andrey puts a sign-in handle on the page of /p/dev (the code form is not offered there).
        await enrol(s, new Authenticator(), "andrey");
        const clientId = await register(s);
        const code = totp(s);
        const devTxn = String(cfgOf(await authorize(s, clientId, { profile: "dev" })).txn);
        const answer = await loginTotp(s, devTxn, code, "dev");
        expect(answer.status).toBe(403);
        expect(answer.headers.location).toBeUndefined();
        expect(existsSync(join(s.dir, STATE_FILES.totpFailures))).toBe(false);
        // The code was not spent: it still signs in where olya is admitted.
        const familyTxn = txnOf(await authorize(s, clientId, { profile: "family" }));
        expect((await loginTotp(s, familyTxn, code, "family")).status).toBe(302);
      },
      { totp: false },
    );
  });

  it(`P4e @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the login page offers the code form only where the owner of the TOTP secret is admitted`, async () => {
    await withStand(
      async (s) => {
        totpEnrol({ authState: s.dir, owner: "olya" }, s.io);
        const clientId = await register(s);
        expect((await authorize(s, clientId, { profile: "dev" })).body).not.toContain("/authorize/totp");
        expect((await authorize(s, clientId, { profile: "family" })).body).toContain('action="/p/family/authorize/totp"');
      },
      { totp: false },
    );
  });

  it(`P4f @req:bea88451-7536-4a91-88b1-3c89cabf3d2c passkey-link records the owner: --owner, else the legacy owner; without a policy no owner`, async () => {
    await withStand(async (s) => {
      enrolmentToken(s, "olya");
      expect((JSON.parse(readFileSync(join(s.dir, STATE_FILES.enrolment), "utf8")) as { owner?: string }).owner).toBe("olya");
      enrolmentToken(s);
      expect((JSON.parse(readFileSync(join(s.dir, STATE_FILES.enrolment), "utf8")) as { owner?: string }).owner).toBe("andrey");
    });
    await withStand(
      async (s) => {
        enrolmentToken(s);
        expect(Object.keys(JSON.parse(readFileSync(join(s.dir, STATE_FILES.enrolment), "utf8")) as object).sort()).toEqual(["expiresAt", "tokenHash"]);
      },
      { policy: null },
    );
  });

  it(`P4f2 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c passkey-link and totp-enrol refuse an owner the policy does not name`, async () => {
    await withStand(async (s) => {
      expect(() => passkeyLink({ authState: s.dir, publicUrl: PUBLIC_URL, owner: "mallory" }, s.io)).toThrow(/unknown owner "mallory"/);
      expect(() => totpEnrol({ authState: s.dir, owner: "mallory", force: true }, s.io)).toThrow(/unknown owner "mallory"/);
    });
  });

  it(`P4f3 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c --owner without an access policy is refused`, async () => {
    await withStand(
      async (s) => {
        expect(() => passkeyLink({ authState: s.dir, publicUrl: PUBLIC_URL, owner: "olya" }, s.io)).toThrow(/--owner needs an access policy/);
      },
      { policy: null },
    );
  });

  it(`P4g @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a passkey enrolled by a link takes the link's owner`, async () => {
    await withStand(async (s) => {
      await enrol(s, new Authenticator(), "olya");
      await enrol(s, new Authenticator());
      expect(s.store.listPasskeys().map((passkey) => passkey.owner)).toEqual(["olya", "andrey"]);
    });
  });

  it(`P4h @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a passkey of an owner the policy no longer names signs in nowhere`, async () => {
    await withStand(async (s) => {
      const olya = new Authenticator();
      await enrol(s, olya, "olya");
      const policy = clone(POLICY) as unknown as { owners: Record<string, unknown>; profiles: Record<string, { owners: string[] }> };
      delete policy.owners.olya;
      policy.profiles.family.owners = ["andrey"];
      writePolicy(s.dir, policy);
      const clientId = await register(s);
      for (const profile of ["family", "personal", undefined]) {
        expect((await passkeyLogin(s, olya, clientId, profile)).status).toBe(401);
      }
    });
  });
});

describe("mcp --http OAuth owners — a profile removed from the policy", () => {
  it(`P4i @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a family of a profile the policy no longer names gets 401 and invalid_grant, never an internal error`, async () => {
    await withStand(async (s) => {
      const legacy = await tokensFor(s);
      const policy = clone(POLICY) as unknown as { profiles: Record<string, unknown>; legacy: { profile: string } };
      delete policy.profiles.personal;
      policy.legacy.profile = "dev";
      writePolicy(s.dir, policy);
      expect((await mcpCall(s, legacy.access)).status).toBe(401);
      const answer = await refreshGrant(s, legacy.refresh, legacy.clientId);
      expect(answer.status).toBe(400);
      expect(json(answer).error).toBe("invalid_grant");
    });
  });
});

// ================================================================== independence

describe("mcp --http OAuth owners — two families of one client on two profiles", () => {
  it(`P5 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the dev family revoked by a reused refresh token leaves the personal family working`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const personal = await tokensFor(s, "personal", clientId);
      const dev = await tokensFor(s, "dev", clientId);
      expect((await mcpCall(s, dev.access, "dev")).status).toBe(503);
      const nextDev = await rotate(s, dev, "dev");
      s.clock.t += REFRESH_REPLAY_WINDOW_MS + 1;
      const reused = await refreshGrant(s, dev.refresh, clientId, "dev");
      expect(reused.status).toBe(400);
      expect((await mcpCall(s, nextDev.access, "dev")).status).toBe(401);
      const nextPersonal = await rotate(s, personal, "personal");
      expect((await mcpCall(s, nextPersonal.access, "personal")).status).toBe(200);
      const families = Object.values(tokenFile(s).families);
      expect(families.map((family) => [family.profile, family.revoked]).sort()).toEqual([
        ["dev", true],
        ["personal", false],
      ]);
    });
  });
});

// ================================================================== 24 hours

describe("mcp --http OAuth owners — a sensitive profile ends the session 24 hours after the sign-in", () => {
  it(`P6 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c at T + 23 h 59 min a dev family refreshes and its access token works; at T + 24 h 1 min that token is 401 and the refresh invalid_grant, the family not revoked`, async () => {
    await withStand(async (s) => {
      const dev = await tokensFor(s, "dev");
      s.clock.t = dev.signedInAt + SENSITIVE_SESSION_MS - MINUTE;
      const late = await rotate(s, dev, "dev");
      expect((await mcpCall(s, late.access, "dev")).status).toBe(503);
      s.clock.t = dev.signedInAt + SENSITIVE_SESSION_MS + MINUTE;
      expect((await mcpCall(s, late.access, "dev")).status).toBe(401);
      const answer = await refreshGrant(s, late.refresh, late.clientId, "dev");
      expect(answer.status).toBe(400);
      expect(json(answer).error).toBe("invalid_grant");
      expect(Object.values(tokenFile(s).families).map((family) => family.revoked)).toEqual([false]);
    });
  });

  it(`P6b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c an access token issued at T + 23 h 59 min expires at the limit: expires_in 60`, async () => {
    await withStand(async (s) => {
      const dev = await tokensFor(s, "dev");
      expect(dev.expiresIn).toBe(ACCESS_TOKEN_TTL_MS / 1000);
      s.clock.t = dev.signedInAt + SENSITIVE_SESSION_MS - MINUTE;
      const late = await rotate(s, dev, "dev");
      expect(late.expiresIn).toBe(60);
      const records = Object.values(tokenFile(s).access).map((record) => record.expiresAt);
      expect(records).toContain(dev.signedInAt + SENSITIVE_SESSION_MS);
    });
  });

  it(`P6c @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a profile that turns sensitive later ends its families at 24 h from their sign-in, access and refresh`, async () => {
    await withStand(async (s) => {
      const personal = await tokensFor(s, "personal");
      s.clock.t = personal.signedInAt + SENSITIVE_SESSION_MS - 5 * MINUTE;
      const late = await rotate(s, personal, "personal");
      expect(late.expiresIn).toBe(ACCESS_TOKEN_TTL_MS / 1000);
      const policy = clone(POLICY);
      policy.profiles.personal.sensitive = true;
      writePolicy(s.dir, policy);
      s.clock.t = personal.signedInAt + SENSITIVE_SESSION_MS - 1;
      expect((await mcpCall(s, late.access, "personal")).status).toBe(200);
      s.clock.t = personal.signedInAt + SENSITIVE_SESSION_MS;
      expect((await mcpCall(s, late.access, "personal")).status).toBe(401);
      s.clock.t = personal.signedInAt + SENSITIVE_SESSION_MS + MINUTE;
      expect((await mcpCall(s, late.access, "personal")).status).toBe(401);
      expect(json(await refreshGrant(s, late.refresh, late.clientId, "personal")).error).toBe("invalid_grant");
    });
  });

  it(`P6d @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a family of a profile that is not sensitive still refreshes at T + 24 h 1 min`, async () => {
    await withStand(async (s) => {
      const personal = await tokensFor(s, "personal");
      s.clock.t = personal.signedInAt + SENSITIVE_SESSION_MS + MINUTE;
      const next = await rotate(s, personal, "personal");
      expect((await mcpCall(s, next.access, "personal")).status).toBe(200);
    });
  });

  it(`P6e @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the limit is exact: a refresh at T + 24 h - 1 ms is granted, at T + 24 h it is invalid_grant`, async () => {
    await withStand(async (s) => {
      const dev = await tokensFor(s, "dev");
      s.clock.t = dev.signedInAt + SENSITIVE_SESSION_MS - 1;
      const last = await rotate(s, dev, "dev");
      expect(last.expiresIn).toBe(0);
      s.clock.t = dev.signedInAt + SENSITIVE_SESSION_MS;
      expect(json(await refreshGrant(s, last.refresh, last.clientId, "dev")).error).toBe("invalid_grant");
    });
  });

  it(`P6g @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the 24 hours run from the sign-in, not from the code exchange`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const { code, verifier } = await codeFor(s, clientId, "dev");
      const signedInAt = s.clock.t;
      s.clock.t += 2 * MINUTE;
      const answer = await exchange(s, { code, verifier, clientId }, { profile: "dev" });
      expect(answer.status).toBe(200);
      s.clock.t = signedInAt + SENSITIVE_SESSION_MS + MINUTE;
      expect(json(await refreshGrant(s, String(json(answer).refresh_token), clientId, "dev")).error).toBe("invalid_grant");
    });
  });

  it(`P6f @req:bea88451-7536-4a91-88b1-3c89cabf3d2c mcp-auth tokens shows a sensitive family as no longer active past its limit`, async () => {
    await withStand(async (s) => {
      await tokensFor(s, "dev");
      await tokensFor(s, "personal");
      s.clock.t += SENSITIVE_SESSION_MS + MINUTE;
      const families = s.store.listFamilies();
      expect(families.map((family) => [family.profile, family.active]).sort()).toEqual([
        ["dev", false],
        ["personal", true],
      ]);
    });
  });
});

// ================================================================== records written before

describe("mcp --http OAuth owners — records written before keep working as the legacy owner and profile", () => {
  it(`P7 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c families, a passkey, the TOTP secret and a link written without owners work at the legacy address as andrey · personal, and reading them rewrites no file`, async () => {
    await withStand(
      async (s) => {
        const passkey = new Authenticator();
        expect((await enrol(s, passkey)).status).toBe(200);
        const byCode = await tokensFor(s);
        const byPasskey = await passkeyTokens(s, passkey);
        expect((await mcpCall(s, byCode.access)).status).toBe(200);
        expect((await mcpCall(s, byPasskey.access)).status).toBe(200);
        const link = enrolmentToken(s);
        writePolicy(s.dir, POLICY);
        const before = digests(s.dir);
        expect((await mcpCall(s, byCode.access)).status).toBe(200);
        expect((await mcpCall(s, byPasskey.access)).status).toBe(200);
        s.io.lines.length = 0;
        expect(listTokens({ authState: s.dir, json: true }, s.io)).toBe(0);
        const listed = JSON.parse(s.io.lines.join("")) as Array<{ owner: string; profile: string }>;
        expect(listed.map((family) => [family.owner, family.profile])).toEqual([
          ["andrey", "personal"],
          ["andrey", "personal"],
        ]);
        expect(showAccess({ authState: s.dir }, s.io)).toBe(0);
        expect(digests(s.dir)).toEqual(before);
        // They keep working: a refresh, the passkey, the TOTP secret and the link.
        expect((await mcpCall(s, (await rotate(s, byCode)).access)).status).toBe(200);
        expect((await mcpCall(s, (await passkeyTokens(s, passkey)).access)).status).toBe(200);
        expect((await mcpCall(s, (await tokensFor(s)).access)).status).toBe(200);
        expect((await enrol(s, new Authenticator(), undefined, link)).status).toBe(200);
        // The old family records were not given owners.
        const old = Object.values(tokenFile(s).families).filter((family) => family.owner === undefined);
        expect(old).toHaveLength(2);
      },
      { policy: null },
    );
  });

  it(`P7d @req:bea88451-7536-4a91-88b1-3c89cabf3d2c mcp-auth tokens names the legacy owner of a family written before owners existed`, async () => {
    await withStand(
      async (s) => {
        await tokensFor(s);
        writePolicy(s.dir, POLICY);
        expect(s.store.listFamilies().map((family) => family.owner)).toEqual(["andrey"]);
      },
      { policy: null },
    );
  });

  it(`P7e @req:bea88451-7536-4a91-88b1-3c89cabf3d2c mcp-auth tokens names the legacy profile of a family written before owners existed`, async () => {
    await withStand(
      async (s) => {
        await tokensFor(s);
        writePolicy(s.dir, POLICY);
        expect(s.store.listFamilies().map((family) => family.profile)).toEqual(["personal"]);
      },
      { policy: null },
    );
  });

  it(`P7f @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the text form of mcp-auth tokens names owner and profile under a policy, and nothing more without one`, async () => {
    await withStand(
      async (s) => {
        await tokensFor(s);
        s.io.lines.length = 0;
        listTokens({ authState: s.dir }, s.io);
        expect(s.io.lines.join("")).not.toContain("owner");
        writePolicy(s.dir, POLICY);
        s.io.lines.length = 0;
        listTokens({ authState: s.dir }, s.io);
        expect(s.io.lines.join("")).toContain("  owner andrey  profile personal\n");
      },
      { policy: null },
    );
  });

  it(`P7b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a family signed in at the legacy address under a policy records andrey · personal, and stops there when the legacy profile is moved`, async () => {
    await withStand(async (s) => {
      const tokens = await tokensFor(s);
      const family = Object.values(tokenFile(s).families)[0];
      expect([family.owner, family.profile]).toEqual(["andrey", "personal"]);
      const policy = clone(POLICY);
      policy.legacy.profile = "dev";
      writePolicy(s.dir, policy);
      expect((await mcpCall(s, tokens.access)).status).toBe(401);
    });
  });

  it(`P7c @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a family of the former legacy profile is refused a refresh at the legacy address once the legacy profile is moved`, async () => {
    await withStand(async (s) => {
      const tokens = await tokensFor(s);
      const policy = clone(POLICY);
      policy.legacy.profile = "dev";
      writePolicy(s.dir, policy);
      expect(json(await refreshGrant(s, tokens.refresh, tokens.clientId)).error).toBe("invalid_grant");
    });
  });
});

// ================================================================== the sign-in page

describe("mcp --http OAuth owners — the sign-in shows nobody's passkeys", () => {
  it(`P8 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the login page of every realm lists no credential id`, async () => {
    await withStand(async (s) => {
      const first = new Authenticator();
      const second = new Authenticator();
      await enrol(s, first, "andrey");
      await enrol(s, second, "olya");
      const clientId = await register(s);
      for (const profile of [undefined, "dev", "family"]) {
        const page = await authorize(s, clientId, { profile });
        expect(Object.keys(cfgOf(page)).sort()).toEqual(["base", "challenge", "rpId", "txn"]);
        for (const id of [first.id, second.id]) {
          expect(page.body).not.toContain(id.toString("base64url"));
        }
        expect(page.body).not.toContain("allowCredentials");
        expect(cfgOf(page).base).toBe(prefixOf(profile));
      }
    });
  });

  it(`P8b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a passkey is enrolled as a discoverable credential`, async () => {
    await withStand(async (s) => {
      const page = await send(s.socket, "GET", "/enrol");
      expect(page.body).toContain("residentKey:'required'");
      expect(page.body).toContain("requireResidentKey:true");
    });
  });

  it(`P8c @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the passkey that signs in is found by the assertion: two owners' passkeys each open their own family`, async () => {
    await withStand(async (s) => {
      const andrey = new Authenticator();
      const olya = new Authenticator();
      await enrol(s, andrey, "andrey");
      await enrol(s, olya, "olya");
      await passkeyTokens(s, olya, "family");
      await passkeyTokens(s, andrey, "family");
      expect(Object.values(tokenFile(s).families).map((family) => family.owner)).toEqual(["olya", "andrey"]);
    });
  });
});

describe("mcp --http OAuth owners — the sign-in names its profile", () => {
  it(`P8d @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the login page of a profile names the profile; the legacy page names none`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      expect((await authorize(s, clientId, { profile: "dev" })).body).toContain("Profile: <b>dev</b>");
      expect((await authorize(s, clientId)).body).not.toContain("Profile:");
    });
  });
});

// ================================================================== broken policy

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

describe("mcp --http OAuth owners — a broken access policy fails closed", () => {
  it(`P9 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the server does not start on an access.json that names an unknown owner in a profile`, async () => {
    const base = mkdtempSync(join(root, "st-"));
    const vaultDir = join(base, "vault");
    mkdirSync(vaultDir);
    const authState = ensureStateDir(join(base, "auth"));
    const policy = clone(POLICY);
    policy.profiles.dev.owners = ["andrey", "mallory"];
    writePolicy(authState, policy);
    const proc = fakeProc();
    await expect(
      startHttpMode(
        { socket: join(base, "s.sock"), vault: vaultDir, publicUrl: PUBLIC_URL, authState },
        { version: "t", makeRunner: () => async () => ({ stdout: "", stderr: "", exitCode: 0 }), proc },
      ),
    ).rejects.toThrow(/unknown owner "mallory"/);
    expect(existsSync(join(base, "s.sock"))).toBe(false);
    expect(existsSync(join(authState, STATE_FILES.serverLock))).toBe(false);
  });

  it(`P9b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c under a broken policy no access token is accepted, at the legacy address or a profile`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const legacy = await tokensFor(s, undefined, clientId);
      const dev = await tokensFor(s, "dev", clientId);
      writePolicy(s.dir, "{ broken");
      expect((await mcpCall(s, legacy.access)).status).toBe(401);
      expect((await mcpCall(s, dev.access, "dev")).status).toBe(401);
      expect(s.calls).toHaveLength(0);
    });
  });

  it(`P9d @req:bea88451-7536-4a91-88b1-3c89cabf3d2c under a broken policy the token and authorize endpoints issue nothing and answer 500`, async () => {
    await withStand(async (s) => {
      const clientId = await register(s);
      const legacy = await tokensFor(s, undefined, clientId);
      const { code, verifier } = await codeFor(s, clientId);
      writePolicy(s.dir, "{ broken");
      expect((await exchange(s, { code, verifier, clientId })).status).toBe(500);
      expect((await refreshGrant(s, legacy.refresh, clientId)).status).toBe(500);
      expect((await authorize(s, clientId)).status).toBe(500);
    });
  });

  it(`P9e @req:bea88451-7536-4a91-88b1-3c89cabf3d2c under a broken policy the documents and endpoints of a profile answer 500, not 404`, async () => {
    await withStand(async (s) => {
      writePolicy(s.dir, "{ broken");
      for (const path of ["/p/dev/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server/p/dev", "/p/dev/authorize"]) {
        expect((await send(s.socket, "GET", path)).status).toBe(500);
      }
    });
  });

  it(`P9c @req:bea88451-7536-4a91-88b1-3c89cabf3d2c mcp-auth access prints the effective policy, or the reason it is refused`, async () => {
    await withStand(async (s) => {
      s.io.lines.length = 0;
      expect(showAccess({ authState: s.dir }, s.io)).toBe(0);
      const text = s.io.lines.join("");
      expect(text).toContain("profile  dev  sensitive (24 h)  owners andrey");
      expect(text).toContain("legacy   owner andrey  profile personal");
      writePolicy(s.dir, { ...POLICY, extra: 1 });
      expect(showAccess({ authState: s.dir }, s.io)).toBe(1);
      expect(s.io.errLines.join("")).toContain('unknown key "extra"');
    });
    await withStand(
      async (s) => {
        s.io.lines.length = 0;
        expect(showAccess({ authState: s.dir }, s.io)).toBe(0);
        expect(s.io.lines.join("")).toContain("No access.json");
      },
      { policy: null },
    );
  });
});

describe("mcp --http OAuth owners — every OAuth endpoint reads the policy", () => {
  it(`P9f @req:bea88451-7536-4a91-88b1-3c89cabf3d2c under a broken policy a code issued without one is not exchanged, and registration and the legacy documents answer 500`, async () => {
    await withStand(
      async (s) => {
        const clientId = await register(s);
        const { code, verifier } = await codeFor(s, clientId);
        writePolicy(s.dir, "{ broken");
        expect((await exchange(s, { code, verifier, clientId })).status).toBe(500);
        expect((await postJson(s, "/register", { redirect_uris: [CLAUDE_CALLBACK], client_name: "Late" })).status).toBe(500);
        expect((await send(s.socket, "GET", "/.well-known/oauth-protected-resource")).status).toBe(500);
      },
      { policy: null },
    );
  });
});

describe("mcp --http OAuth owners — the file of the policy", () => {
  const stand = (): { dir: string; store: AuthStore } => {
    const dir = ensureStateDir(join(mkdtempSync(join(root, "f-")), "auth"));
    return { dir, store: new AuthStore(dir) };
  };

  it(`P10ze @req:bea88451-7536-4a91-88b1-3c89cabf3d2c access.json that is a symbolic link is refused`, () => {
    const { dir, store } = stand();
    const outside = join(dir, "..", "elsewhere.json");
    writeFileSync(outside, JSON.stringify(POLICY), { mode: 0o600 });
    symlinkSync(outside, join(dir, STATE_FILES.access));
    expect(() => store.policy()).toThrow(/symbolic link/);
  });

  it(`P10zf @req:bea88451-7536-4a91-88b1-3c89cabf3d2c access.json writable by group or others is refused`, () => {
    const { dir, store } = stand();
    writePolicy(dir, POLICY);
    chmodSync(join(dir, STATE_FILES.access), 0o620);
    expect(() => store.policy()).toThrow(/writable by group or others/);
    chmodSync(join(dir, STATE_FILES.access), 0o644);
    expect(store.policy().explicit).toBe(true);
  });

  it(`P10zg @req:bea88451-7536-4a91-88b1-3c89cabf3d2c access.json that is not a regular file is refused`, () => {
    const { dir, store } = stand();
    mkdirSync(join(dir, STATE_FILES.access));
    expect(() => store.policy()).toThrow(/not a regular file/);
  });

  it(`P10zk @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a FIFO in place of access.json is refused at once, without waiting for a writer`, () => {
    const { dir, store } = stand();
    const fifo = join(dir, STATE_FILES.access);
    execFileSync("mkfifo", [fifo]);
    // A writer that would unblock a blocking open only after four seconds.
    const writer = spawn("sh", ["-c", `sleep 4; exec 3>"${fifo}"`], { detached: true, stdio: "ignore" });
    try {
      const started = Date.now();
      expect(() => store.policy()).toThrow(/not a regular file/);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      try {
        process.kill(-(writer.pid ?? 0), "SIGKILL");
      } catch {
        // already gone
      }
    }
  });

  it(`P10zh @req:bea88451-7536-4a91-88b1-3c89cabf3d2c access.json of another user is refused`, () => {
    const { dir, store } = stand();
    writePolicy(dir, POLICY);
    const real = process.getuid;
    process.getuid = () => (real?.() ?? 0) + 1;
    try {
      expect(() => store.policy()).toThrow(/belongs to another user/);
    } finally {
      process.getuid = real;
    }
  });
});

// ================================================================== strict validation

describe("mcp --http OAuth owners — access.json is validated strictly", () => {
  const variant = (edit: (policy: Record<string, any>) => void): string => {
    const policy = clone(POLICY) as unknown as Record<string, any>;
    edit(policy);
    return JSON.stringify(policy);
  };
  const cases: Array<[string, string, RegExp]> = [
    ["P10a", "{ broken", /not valid JSON/],
    ["P10b", variant((p) => (p.extra = true)), /unknown key "extra" in the policy/],
    ["P10c", variant((p) => (p.version = 2)), /version must be 1/],
    ["P10d", variant((p) => (p.profiles.dev.owners = ["andrey", "mallory"])), /unknown owner "mallory"/],
    ["P10e", variant((p) => (p.profiles.dev.owners = [])), /non-empty owners list/],
    ["P10f", variant((p) => (p.legacy.owner = "olya")), /legacy owner "olya" is not admitted to the legacy profile "personal"/],
    ["P10g", variant((p) => (p.owners.Andrey = { name: "A" })), /owner id "Andrey"/],
    ["P10h", variant((p) => (p.profiles["dev_x"] = { owners: ["andrey"], sensitive: false })), /profile name "dev_x"/],
    ["P10i", variant((p) => (p.profiles.dev.sensitive = "yes")), /sensitive must be true or false/],
    ["P10j", variant((p) => (p.profiles.dev.owners = ["andrey", "andrey"])), /twice/],
    ["P10k", variant((p) => (p.owners.olya.role = "x")), /unknown key "role" in owner "olya"/],
    ["P10l", variant((p) => (p.profiles.dev.ttl = 1)), /unknown key "ttl" in profile "dev"/],
    ["P10m", variant((p) => (p.legacy.extra = 1)), /unknown key "extra" in legacy/],
    ["P10n", variant((p) => (p.legacy.profile = "nope")), /unknown profile "nope"/],
    ["P10o", variant((p) => (p.owners = {})), /owners is empty/],
    ["P10p", variant((p) => delete p.profiles.dev.sensitive), /profile "dev" has no "sensitive"/],
    ["P10q", variant((p) => (p.owners.olya = { name: " " })), /non-empty name/],
    ["P10r", variant((p) => (p.legacy.owner = "mallory")), /legacy names an unknown owner/],
    ["P10s", variant((p) => (p.profiles = {})), /profiles is empty/],
    ["P10t", "[]", /not a JSON object/],
    ["P10u", variant((p) => (p.owners.x23456789012345678901234567890123 = { name: "long" })), /owner id/],
    ["P10w", variant((p) => (p.owners = [])), /owners must be an object/],
    ["P10x", variant((p) => (p.profiles = "x")), /profiles must be an object/],
    ["P10y", variant((p) => (p.legacy = null)), /legacy must be an object/],
    ["P10z", variant((p) => (p.owners.olya = "Olya")), /owner "olya" must be an object/],
    ["P10za", variant((p) => (p.profiles.dev = ["andrey"])), /profile "dev" must be an object/],
    ["P10zb", variant((p) => (p.profiles.dev.owners = "andrey")), /non-empty owners list/],
    ["P10zc", JSON.stringify(POLICY).replace('"dev":{', '"dev":{"owners":["andrey"],"sensitive":false},"dev":{'), /the key "dev" appears twice/],
    ["P10zd", JSON.stringify(POLICY).replace('"sensitive":true}', '"sensitive":true,"sensitive":false}'), /the key "sensitive" appears twice/],
    ["P10zi", JSON.stringify(POLICY).replace('"olya":{', '"ol\\"ya":{'), /owner id "ol"ya"/],
    ["P10zj", JSON.stringify(POLICY).replace('"family":{', '"d\\u0065v":{'), /the key "dev" appears twice/],
  ];
  for (const [axis, text, reason] of cases) {
    it(`${axis} @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a policy is refused: ${reason.source}`, () => {
      expect(() => parseAccessPolicy(text)).toThrow(AccessPolicyError);
      expect(() => parseAccessPolicy(text)).toThrow(reason);
    });
  }

  it(`P10v @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a valid policy is accepted as written, and a 32-character name is allowed`, () => {
    const policy = clone(POLICY) as unknown as Record<string, any>;
    policy.owners["a1234567890123456789012345678901"] = { name: "Long" };
    const parsed = parseAccessPolicy(JSON.stringify(policy));
    expect(parsed.explicit).toBe(true);
    expect(parsed.legacy).toEqual({ owner: "andrey", profile: "personal" });
    expect(parsed.profiles.dev).toEqual({ owners: ["andrey"], sensitive: true });
    expect(Object.keys(parsed.owners)).toContain("a1234567890123456789012345678901");
  });
});

// ================================================================== journal

describe("mcp --http OAuth owners — the journal of a profile realm", () => {
  it(`P11 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the lines of a profile realm name the profile, the legacy lines carry none`, async () => {
    await withStand(async (s) => {
      await tokensFor(s, "dev");
      const devLines = journal(s).filter((line) => line.event === "login" || line.event === "token");
      expect(devLines.length).toBeGreaterThan(0);
      for (const line of devLines) expect(line.profile).toBe("dev");
      const before = journal(s).length;
      await tokensFor(s);
      for (const line of journal(s).slice(before)) {
        expect(line.profile).toBeUndefined();
        expect(line.owner).toBeUndefined();
      }
    });
  });

  for (const [axis, event] of [
    ["P11b", "login"],
    ["P11c", "token"],
    ["P11d", "refresh"],
  ] as const) {
    it(`${axis} @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the ${event} line of a profile realm names the owner`, async () => {
      await withStand(async (s) => {
        const olya = new Authenticator();
        await enrol(s, olya, "olya");
        const tokens = await passkeyTokens(s, olya, "family");
        await rotate(s, tokens, "family");
        const lines = journal(s).filter((line) => line.profile === "family" && line.outcome === "ok" && line.event === event);
        expect(lines.map((line) => line.owner)).toEqual(["olya"]);
      });
    });
  }
});

// ================================================================== review round 1

/** A software authenticator that presents the credential id of `victim` with a key of its own. */
function forgedWithIdOf(victim: Authenticator): Authenticator {
  const forged = new Authenticator();
  Object.defineProperty(forged, "id", { value: victim.id });
  return forged;
}

describe("mcp --http OAuth owners — a passkey of one owner cannot be replaced through the link of another", () => {
  it(`P13 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c an enrolment through olya's link that presents andrey's credential id is refused, and andrey still signs in`, async () => {
    await withStand(async (s) => {
      const andrey = new Authenticator();
      expect((await enrol(s, andrey, "andrey")).status).toBe(200);
      const answer = await enrol(s, forgedWithIdOf(andrey), "olya");
      expect(answer.status).toBe(400);
      expect(s.store.listPasskeys().map((passkey) => passkey.owner)).toEqual(["andrey"]);
      expect((await passkeyTokens(s, andrey, "dev")).access).not.toBe("");
    });
  });

  it(`P13b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c without a policy, and for the same owner, a credential id enrolled again replaces the record as before`, async () => {
    await withStand(
      async (s) => {
        const first = new Authenticator();
        await enrol(s, first);
        expect((await enrol(s, forgedWithIdOf(first))).status).toBe(200);
        expect(s.store.listPasskeys()).toHaveLength(1);
      },
      { policy: null },
    );
    await withStand(async (s) => {
      const first = new Authenticator();
      await enrol(s, first, "olya");
      expect((await enrol(s, forgedWithIdOf(first), "olya")).status).toBe(200);
      expect(s.store.listPasskeys().map((passkey) => passkey.owner)).toEqual(["olya"]);
    });
  });
});

describe("mcp --http OAuth owners — a passkey of one owner is not replaced while access.json is missing", () => {
  it(`P13c @req:bea88451-7536-4a91-88b1-3c89cabf3d2c while access.json is missing a link created for olya replaces neither andrey's passkey nor one without an owner`, async () => {
    await withStand(async (s) => {
      rmSync(join(s.dir, STATE_FILES.access));
      const ownerless = new Authenticator();
      expect((await enrol(s, ownerless)).status).toBe(200);
      writePolicy(s.dir, POLICY);
      const andrey = new Authenticator();
      expect((await enrol(s, andrey, "andrey")).status).toBe(200);
      const token = enrolmentToken(s, "olya");
      rmSync(join(s.dir, STATE_FILES.access));
      expect((await enrol(s, forgedWithIdOf(andrey), undefined, token)).status).toBe(400);
      expect((await enrol(s, forgedWithIdOf(ownerless), undefined, token)).status).toBe(400);
      expect(s.store.listPasskeys().map((passkey) => passkey.owner ?? "(none)")).toEqual(["(none)", "andrey"]);
    });
  });

  it(`P13d @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a refused attempt to enrol another owner's credential id is written to the security journal`, async () => {
    await withStand(async (s) => {
      const andrey = new Authenticator();
      await enrol(s, andrey, "andrey");
      expect((await enrol(s, forgedWithIdOf(andrey), "olya")).status).toBe(400);
      expect(journal(s).filter((line) => line.event === "enrol" && line.outcome === "taken")).toHaveLength(1);
    });
  });
});

describe("mcp --http OAuth owners — access.json gone missing", () => {
  it(`P14 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the access token of a family written under the policy is refused while access.json is missing, and accepted again when it is back`, async () => {
    await withStand(async (s) => {
      const tokens = await tokensFor(s);
      rmSync(join(s.dir, STATE_FILES.access));
      expect((await mcpCall(s, tokens.access)).status).toBe(401);
      writePolicy(s.dir, POLICY);
      expect((await mcpCall(s, tokens.access)).status).toBe(200);
    });
  });

  it(`P14b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a family written under the policy gets no refresh while access.json is missing`, async () => {
    await withStand(async (s) => {
      const tokens = await tokensFor(s);
      rmSync(join(s.dir, STATE_FILES.access));
      expect(json(await refreshGrant(s, tokens.refresh, tokens.clientId)).error).toBe("invalid_grant");
      writePolicy(s.dir, POLICY);
      expect((await refreshGrant(s, tokens.refresh, tokens.clientId)).status).toBe(200);
    });
  });

  it(`P14c @req:bea88451-7536-4a91-88b1-3c89cabf3d2c mcp-auth tokens lists a family written under the policy as not active while access.json is missing`, async () => {
    await withStand(async (s) => {
      await tokensFor(s);
      rmSync(join(s.dir, STATE_FILES.access));
      expect(s.store.listFamilies().map((family) => family.active)).toEqual([false]);
    });
  });

  it(`P15 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c while access.json is missing a passkey or TOTP secret with an owner signs in nowhere, and nothing is issued`, async () => {
    await withStand(async (s) => {
      const olya = new Authenticator();
      await enrol(s, olya, "olya");
      rmSync(join(s.dir, STATE_FILES.access));
      const clientId = await register(s);
      expect((await passkeyLogin(s, olya, clientId)).status).toBe(401);
      const page = await authorize(s, clientId);
      expect(page.body).not.toContain("/authorize/totp");
      expect((await loginTotp(s, String(cfgOf(page).txn), totp(s))).status).toBe(403);
      writePolicy(s.dir, POLICY);
      expect(tokenFile(s).families).toEqual({});
    });
  });
});

describe("mcp --http OAuth owners — mcp-auth tokens shows what is still usable", () => {
  it(`P16 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a family whose owner is removed from its profile is listed as no longer active`, async () => {
    await withStand(async (s) => {
      const olya = new Authenticator();
      await enrol(s, olya, "olya");
      await passkeyTokens(s, olya, "family");
      expect(s.store.listFamilies().map((family) => family.active)).toEqual([true]);
      const policy = clone(POLICY);
      policy.profiles.family.owners = ["andrey"];
      writePolicy(s.dir, policy);
      expect(s.store.listFamilies().map((family) => family.active)).toEqual([false]);
    });
  });
});

describe("mcp --http OAuth owners — mcp-auth tokens and the address a family was issued at", () => {
  it(`P16b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a family of the legacy address is listed as no longer active once the legacy profile is moved`, async () => {
    await withStand(async (s) => {
      await tokensFor(s);
      await tokensFor(s, "personal");
      const policy = clone(POLICY);
      policy.legacy.profile = "dev";
      writePolicy(s.dir, policy);
      expect(s.store.listFamilies().map((family) => family.active)).toEqual([false, true]);
    });
  });
});

describe("mcp --http OAuth owners — the owner of an enrolment comes from the link that was checked", () => {
  it(`P17b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the check of an enrolment link returns the owner it was created for`, async () => {
    await withStand(async (s) => {
      const token = enrolmentToken(s, "olya");
      expect(s.store.checkEnrolment(token)?.owner).toBe("olya");
      expect(s.store.checkEnrolment(`${token}x`)).toBeNull();
    });
  });

  it(`P17 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a new link issued while an enrolment completes does not change the owner of the passkey`, async () => {
    await withStand(async (s) => {
      const token = enrolmentToken(s, "olya");
      const optionsAnswer = await postJson(s, "/enrol/options", { t: token });
      const original = s.store.checkEnrolment.bind(s.store);
      s.store.checkEnrolment = (value: string) => {
        const link = original(value);
        s.store.createEnrolment("andrey");
        return link;
      };
      const answer = await postJson(s, "/enrol", { t: token, ...new Authenticator().attestation(String(json(optionsAnswer).challenge)) });
      expect(answer.status).toBe(200);
      expect(s.store.listPasskeys().map((passkey) => passkey.owner)).toEqual(["olya"]);
    });
  });
});

// ================================================================== the MCP endpoint of a profile

describe("mcp --http OAuth owners — the MCP endpoint of a profile", () => {
  it(`P12 @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a profile without a handler answers 503 profile_not_served after the token check`, async () => {
    await withStand(async (s) => {
      const dev = await tokensFor(s, "dev");
      expect((await mcpCall(s, null, "dev")).status).toBe(401);
      const answer = await mcpCall(s, dev.access, "dev");
      expect(answer.status).toBe(503);
      expect(json(answer).error).toBe("profile_not_served");
    });
  });

  it(`P12c @req:bea88451-7536-4a91-88b1-3c89cabf3d2c a token of a profile this process does not serve runs nothing of this vault`, async () => {
    await withStand(async (s) => {
      const dev = await tokensFor(s, "dev");
      await mcpCall(s, dev.access, "dev");
      expect(s.calls).toHaveLength(0);
      const personal = await tokensFor(s, "personal");
      expect((await mcpCall(s, personal.access, "personal")).status).toBe(200);
      expect(s.calls).toHaveLength(1);
    });
  });

  it(`P12b @req:bea88451-7536-4a91-88b1-3c89cabf3d2c the legacy profile's own path runs the vault of this process; a profile handler serves the other profiles`, async () => {
    await withStand(
      async (s) => {
        const personal = await tokensFor(s, "personal");
        expect((await mcpCall(s, personal.access, "personal")).status).toBe(200);
        expect(s.calls).toHaveLength(1);
        const dev = await tokensFor(s, "dev");
        const answer = await mcpCall(s, dev.access, "dev");
        expect(answer.status).toBe(200);
        expect(json(answer).profile).toBe("dev");
        expect(s.profileCalls).toEqual(["dev"]);
        expect(s.calls).toHaveLength(1);
      },
      { profileHandler: true },
    );
  });
});
