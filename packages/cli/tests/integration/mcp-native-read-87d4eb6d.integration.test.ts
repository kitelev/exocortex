/** @req:87d4eb6d-e0d6-5ba0-ab6a-fc2cd504a4e1
 * Synthetic native registry/config proof in its own auth directory. No live
 * registration, credential enrollment, provider or existing vault.
 */
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  chmodSync,
  readFileSync,
  existsSync,
  linkSync,
} from "fs";
import { join } from "path";
import { type Server } from "http";
import {
  directFixtureRequest,
  unixFixtureRequest,
  type FixtureAnswer,
} from "../fixtures/nativeReadTransport.js";
import { createHash, generateKeyPairSync, sign } from "crypto";
import {
  OAuthServer,
  createOAuthRouter,
  CLAUDE_CALLBACK,
} from "../../src/mcp/oauth/authServer.js";
import { listenOnSocket } from "../../src/mcp/httpTransport.js";
import {
  AuthStore,
  ensureStateDir,
  STATE_FILES,
  ACCESS_TOKEN_TTL_MS,
} from "../../src/mcp/oauth/authState.js";
import {
  base32Decode,
  hotp,
  totpStep,
  pkceChallenge,
  randomToken,
} from "../../src/mcp/oauth/crypto.js";
import {
  NATIVE_READ_SCOPE,
  NATIVE_READ_CLIENT_FILE,
  NativeReadRegistry,
  parseNativeReadClient,
} from "../../src/mcp/oauth/nativeRead.js";

const REALM = "projected";
const ISSUER = "https://mcp.example.test/p/projected";
const RESOURCE = ISSUER + "/mcp";
const CLIENT = "native-v1.synthetic-public-client-01";
const REDIRECT = "com.example.native:/oauth/callback";
const CONFIG = {
  version: 1,
  realm: REALM,
  clientId: CLIENT,
  redirectUri: REDIRECT,
};
const POLICY = {
  version: 1,
  owners: {
    alice: { name: "Synthetic Alice" },
    bob: { name: "Synthetic Bob" },
  },
  profiles: {
    old: { owners: ["alice"], sensitive: false },
    projected: { owners: ["alice", "bob"], sensitive: true },
  },
  legacy: { owner: "alice", profile: "old" },
};
const T0 = 1798362000000;
function stand(maxEntries = 256) {
  const root = realpathSync.native(
    mkdtempSync(join("/tmp", "exo-native-read-")),
  );
  const dir = ensureStateDir(join(root, "auth"));
  const config = join(dir, NATIVE_READ_CLIENT_FILE);
  const policy = join(dir, STATE_FILES.access);
  const clock = { now: T0 };
  writeFileSync(config, JSON.stringify(CONFIG), { mode: 0o600 });
  writeFileSync(policy, JSON.stringify(POLICY), { mode: 0o600 });
  const store = new AuthStore(dir, () => clock.now);
  const registry = new NativeReadRegistry(
    store,
    REALM,
    ISSUER,
    () => clock.now,
    maxEntries,
  );
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  function attempt(owner = "alice") {
    const verifier = randomToken(32),
      challenge = pkceChallenge(verifier);
    const revision = registry.currentClient(REALM, ISSUER)?.revision ?? "";
    const code = registry.issue({
      clientId: CLIENT,
      redirectUri: REDIRECT,
      resource: RESOURCE,
      scope: NATIVE_READ_SCOPE,
      challenge,
      owner,
      authenticatedAt: clock.now,
      revision,
    });
    if (!code) throw new Error("synthetic native code unexpectedly refused");
    return {
      code,
      verifier,
      clientId: CLIENT,
      redirectUri: REDIRECT,
      resource: RESOURCE,
      scope: NATIVE_READ_SCOPE,
    };
  }
  return {
    root,
    dir,
    config,
    policy,
    clock,
    store,
    registry,
    attempt,
    cleanup,
  };
}
describe("NativeReadOAuthBootstrapV1 @req:87d4eb6d-e0d6-5ba0-ab6a-fc2cd504a4e1", () => {
  it("N1 exact admin client rejects alias/wildcard/other shape and duplicate keys", () => {
    expect(parseNativeReadClient(JSON.stringify(CONFIG))).toMatchObject(CONFIG);
    for (const redirectUri of [
      "com.example.native:/oauth/%63allback",
      "com.example.native:/oauth/../callback",
      "com.example.native://oauth/callback",
      "com.example.native:/oauth/*",
      "com.example.native:/oauth/callback?x=1",
      "com.example.native:/oauth/callback#x",
      "https://claude.ai/api/mcp/auth_callback",
      "http://127.0.0.1:1234/callback",
      "com.example.native:/oauth//callback",
      "com.example.native:/oauth/callback/",
    ])
      expect(() =>
        parseNativeReadClient(JSON.stringify({ ...CONFIG, redirectUri })),
      ).toThrow();
    for (const raw of [
      JSON.stringify({ ...CONFIG, clientId: "ordinary-id" }),
      JSON.stringify({ ...CONFIG, extra: 1 }),
      JSON.stringify(CONFIG).replace('"version":1', '"version":1,"version":1'),
    ])
      expect(() => parseNativeReadClient(raw)).toThrow();
  });
  it("N2 only exact realm/issuer and protected config, no alias, unsafe file or reintroduced bytes", () => {
    const s = stand();
    try {
      expect(s.registry.currentClient("old", ISSUER)).toBeNull();
      expect(s.registry.currentClient(REALM, ISSUER + "/alias")).toBeNull();
      expect(s.registry.currentClient(REALM, ISSUER)?.clientId).toBe(CLIENT);
      const saved = readFileSync(s.config);
      chmodSync(s.config, 0o644);
      expect(s.registry.currentClient(REALM, ISSUER)).toBeNull();
      chmodSync(s.config, 0o600);
      writeFileSync(s.config, saved);
      expect(s.registry.currentClient(REALM, ISSUER)).toBeNull();
    } finally {
      s.cleanup();
    }
  });
  it("N3 refuses symlink and hardlink config, wrong/legacy realm and non-HTTPS issuer at startup", () => {
    const s = stand();
    try {
      expect(
        () =>
          new NativeReadRegistry(
            s.store,
            REALM,
            "http://mcp.example.test/p/projected",
            () => s.clock.now,
          ),
      ).toThrow();
      expect(
        () => new NativeReadRegistry(s.store, "old", ISSUER, () => s.clock.now),
      ).toThrow();
      const saved = readFileSync(s.config);
      const target = join(s.root, "config");
      writeFileSync(target, saved, { mode: 0o600 });
      rmSync(s.config);
      symlinkSync(target, s.config);
      expect(
        () => new NativeReadRegistry(s.store, REALM, ISSUER, () => s.clock.now),
      ).toThrow();
      rmSync(s.config);
      linkSync(target, s.config);
      expect(
        () => new NativeReadRegistry(s.store, REALM, ISSUER, () => s.clock.now),
      ).toThrow();
    } finally {
      s.cleanup();
    }
  });
  it("N4 exact native grant access only, ordinary verifier and restart refuse; no persisted token/client records", () => {
    const s = stand();
    try {
      const e = s.attempt(),
        result = s.registry.exchange(e);
      expect(result).not.toBeNull();
      const token = result!.access_token;
      expect(result).toEqual({
        access_token: token,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_MS / 1000,
        resource: RESOURCE,
        scope: NATIVE_READ_SCOPE,
      });
      expect(s.registry.verify(token, REALM, ISSUER)).toEqual({
        client: CLIENT,
        owner: "alice",
        profile: REALM,
      });
      expect(s.registry.verify(token, "old", ISSUER)).toBeNull();
      expect(s.registry.verify(token, REALM, ISSUER + "/alias")).toBeNull();
      expect(s.store.verifyAccess(token, RESOURCE, REALM)).toBeNull();
      expect(s.store.refresh(token, CLIENT, RESOURCE, RESOURCE, REALM).ok).toBe(
        false,
      );
      expect(existsSync(join(s.dir, STATE_FILES.tokens))).toBe(false);
      expect(existsSync(join(s.dir, STATE_FILES.clients))).toBe(false);
      const restarted = new NativeReadRegistry(
        s.store,
        REALM,
        ISSUER,
        () => s.clock.now,
      );
      expect(restarted.verify(token, REALM, ISSUER)).toBeNull();
      expect(restarted.exchange(e)).toBeNull();
      expect(s.registry.exchange(e)).toBeNull(); // repeated code invalidates exact prior grant only
      expect(s.registry.verify(token, REALM, ISSUER)).toBeNull();
    } finally {
      s.cleanup();
    }
  });
  it("N5 mismatch consumes code; scope, target, client, redirect and PKCE no second issue", () => {
    const s = stand();
    try {
      for (const mutation of [
        { scope: "" },
        { scope: NATIVE_READ_SCOPE + " write" },
        { resource: ISSUER },
        { clientId: "another" },
        { redirectUri: REDIRECT.replace("callback", "%63allback") },
        { verifier: randomToken(32) },
      ]) {
        const e = s.attempt();
        expect(s.registry.exchange({ ...e, ...mutation })).toBeNull();
        expect(s.registry.exchange(e)).toBeNull();
      }
    } finally {
      s.cleanup();
    }
  });
  it("N6 current client/config, owner and revoke-all watermark checked at issue/exchange/access", () => {
    const s = stand();
    try {
      const a = s.registry.exchange(s.attempt("alice"))!,
        b = s.registry.exchange(s.attempt("bob"))!;
      expect(s.registry.verify(a.access_token, REALM, ISSUER)?.owner).toBe(
        "alice",
      );
      expect(s.registry.verify(b.access_token, REALM, ISSUER)?.owner).toBe(
        "bob",
      );
      const immutable = JSON.stringify(POLICY);
      const changed = {
        ...POLICY,
        profiles: {
          ...POLICY.profiles,
          projected: { owners: ["alice"], sensitive: true },
        },
      };
      writeFileSync(s.policy, JSON.stringify(changed));
      expect(s.registry.verify(b.access_token, REALM, ISSUER)).toBeNull();
      writeFileSync(s.policy, immutable);
      expect(s.registry.verify(b.access_token, REALM, ISSUER)).toBeNull();
      const pending = s.attempt();
      s.store.revokeAll(); // same clock tick must refuse
      expect(s.registry.exchange(pending)).toBeNull();
      expect(s.registry.verify(a.access_token, REALM, ISSUER)).toBeNull();
      s.clock.now += 1000;
      const c = s.registry.exchange(s.attempt())!;
      const drift = JSON.stringify({
        ...CONFIG,
        redirectUri: "com.example.native:/oauth/other",
      });
      writeFileSync(s.config, drift);
      expect(s.registry.verify(c.access_token, REALM, ISSUER)).toBeNull();
      writeFileSync(s.config, JSON.stringify(CONFIG));
      expect(s.registry.verify(c.access_token, REALM, ISSUER)).toBeNull();
      expect(s.registry.currentClient(REALM, ISSUER)).toBeNull();
    } finally {
      s.cleanup();
    }
  });
  it("N15 native mode preserves ordinary persisted state; known transitions vs unknown noise", () => {
    const s = stand();
    try {
      const ordinary = s.store.registerClient(
        [CLAUDE_CALLBACK],
        "synthetic ordinary",
      )!.clientId;
      const legacy = s.store.issueTokens(ordinary, RESOURCE, {
        owner: "alice",
        profile: REALM,
        authenticatedAt: s.clock.now,
      });
      expect(
        s.store.verifyAccess(legacy.accessToken, RESOURCE, REALM),
      ).not.toBeNull();
      const legacyTokens = readFileSync(join(s.dir, STATE_FILES.tokens)),
        legacyClients = readFileSync(join(s.dir, STATE_FILES.clients));
      const e = s.attempt();
      expect(
        s.registry.redeem({ ...e, code: "native-code-v1." + randomToken() })
          .outcome,
      ).toBe("noise");
      expect(s.registry.redeem({ ...e, scope: "wrong" })).toEqual({
        response: null,
        outcome: "consumed",
      });
      expect(s.registry.redeem(e)).toEqual({
        response: null,
        outcome: "noise",
      });
      const good = s.attempt(),
        issued = s.registry.redeem(good);
      expect(issued.outcome).toBe("issued");
      expect(s.registry.redeem(good)).toEqual({
        response: null,
        outcome: "reuse",
      });
      expect(s.registry.redeem(good)).toEqual({
        response: null,
        outcome: "noise",
      });
      expect(
        s.registry.verify(issued.response!.access_token, REALM, ISSUER),
      ).toBeNull();
      expect(readFileSync(join(s.dir, STATE_FILES.tokens))).toEqual(
        legacyTokens,
      );
      expect(readFileSync(join(s.dir, STATE_FILES.clients))).toEqual(
        legacyClients,
      );
      expect(
        s.store.verifyAccess(legacy.accessToken, RESOURCE, REALM),
      ).not.toBeNull();
    } finally {
      s.cleanup();
    }
  });
  it("N16 configuration drift blocks pending code and cannot revive on restore", () => {
    const s = stand();
    try {
      const e = s.attempt();
      rmSync(s.config);
      expect(s.registry.exchange(e)).toBeNull();
      writeFileSync(s.config, JSON.stringify(CONFIG), { mode: 0o600 });
      expect(s.registry.exchange(e)).toBeNull();
      expect(s.registry.currentClient(REALM, ISSUER)).toBeNull();
    } finally {
      s.cleanup();
    }
  });
  it("N17 refuses native registry without identical A1 binding and refuses router rebinding", () => {
    const s = stand();
    try {
      const oauth = new OAuthServer({
        publicUrl: "https://mcp.example.test",
        store: s.store,
        now: () => s.clock.now,
      });
      const legacy = async () => undefined;
      expect(() =>
        createOAuthRouter(legacy, oauth, undefined, undefined, s.registry),
      ).toThrow();
      const authorized = { realm: REALM, handle: async () => undefined };
      expect(() =>
        createOAuthRouter(
          legacy,
          oauth,
          undefined,
          { ...authorized, realm: "old" },
          s.registry,
        ),
      ).toThrow();
      expect(() =>
        createOAuthRouter(legacy, oauth, undefined, authorized, s.registry),
      ).not.toThrow();
      expect(() => createOAuthRouter(legacy, oauth)).toThrow();
    } finally {
      s.cleanup();
    }
  });
  it("N19 observed owner removal purges all its prior grants and pending codes, not only requested token", () => {
    const s = stand();
    try {
      const a = s.registry.exchange(s.attempt("alice"))!,
        a2 = s.registry.exchange(s.attempt("alice"))!;
      const b = s.registry.exchange(s.attempt("bob"))!,
        pending = s.attempt("alice");
      const changed = {
        ...POLICY,
        profiles: {
          ...POLICY.profiles,
          projected: { owners: ["bob"], sensitive: true },
        },
      };
      writeFileSync(s.policy, JSON.stringify(changed));
      expect(s.registry.verify(b.access_token, REALM, ISSUER)?.owner).toBe(
        "bob",
      );
      writeFileSync(s.policy, JSON.stringify(POLICY));
      expect(s.registry.verify(a.access_token, REALM, ISSUER)).toBeNull();
      expect(s.registry.verify(a2.access_token, REALM, ISSUER)).toBeNull();
      expect(s.registry.exchange(pending)).toBeNull();
      expect(s.registry.verify(b.access_token, REALM, ISSUER)?.owner).toBe(
        "bob",
      );
      expect(s.registry.exchange(s.attempt("alice"))).not.toBeNull(); // fresh sign-in after restored admission
    } finally {
      s.cleanup();
    }
  });
  it("N20 observed revoke-all marker cannot roll back or resurrect untouched code/access", () => {
    const s = stand();
    try {
      const a = s.registry.exchange(s.attempt("alice"))!,
        b = s.registry.exchange(s.attempt("bob"))!,
        pending = s.attempt();
      s.store.revokeAll(); // same clock tick
      expect(s.registry.verify(a.access_token, REALM, ISSUER)).toBeNull();
      rmSync(join(s.dir, STATE_FILES.revocation));
      expect(s.registry.verify(b.access_token, REALM, ISSUER)).toBeNull();
      expect(s.registry.exchange(pending)).toBeNull();
      expect(s.registry.currentClient(REALM, ISSUER)).toBeNull(); // deny new grant after rollback
    } finally {
      s.cleanup();
    }
  });
  it("N21 malformed revocation marker valid JSON fails closed for native only", () => {
    const s = stand();
    try {
      const a = s.registry.exchange(s.attempt())!;
      writeFileSync(join(s.dir, STATE_FILES.revocation), "{}", { mode: 0o600 });
      expect(s.registry.verify(a.access_token, REALM, ISSUER)).toBeNull();
      rmSync(join(s.dir, STATE_FILES.revocation));
      expect(s.registry.currentClient(REALM, ISSUER)).toBeNull();
    } finally {
      s.cleanup();
    }
  });
  it("N23 code expiring during second observed policy read cannot mint a stale grant", () => {
    const s = stand();
    try {
      const e = s.attempt();
      s.clock.now += 5 * 60_000 - 1;
      const policy = s.store.policy.bind(s.store);
      let calls = 0;
      s.store.policy = () => {
        if (++calls === 2) s.clock.now += 2;
        return policy();
      };
      expect(s.registry.exchange(e)).toBeNull();
    } finally {
      s.cleanup();
    }
  });
  it("N24 access expiring during second observed policy read cannot return stale identity", () => {
    const s = stand();
    try {
      const grant = s.registry.exchange(s.attempt())!;
      s.clock.now += ACCESS_TOKEN_TTL_MS - 1;
      const policy = s.store.policy.bind(s.store);
      let calls = 0;
      s.store.policy = () => {
        if (++calls === 2) s.clock.now += 2;
        return policy();
      };
      expect(s.registry.verify(grant.access_token, REALM, ISSUER)).toBeNull();
    } finally {
      s.cleanup();
    }
  });
  it("N7 bounded capacity, expiry and clock rollback refuse without untracked issue", () => {
    const s = stand(2);
    try {
      const a = s.attempt(),
        b = s.attempt();
      const r = s.registry.currentClient(REALM, ISSUER)!;
      expect(
        s.registry.issue({
          clientId: CLIENT,
          redirectUri: REDIRECT,
          resource: RESOURCE,
          scope: NATIVE_READ_SCOPE,
          challenge: pkceChallenge(randomToken(32)),
          owner: "alice",
          authenticatedAt: s.clock.now,
          revision: r.revision,
        }),
      ).toBeNull();
      const x = s.registry.exchange(a)!,
        y = s.registry.exchange(b)!;
      expect(x.access_token).not.toBe(y.access_token);
      s.clock.now += 5 * 60_000; // codes expired, active grant registry remains full
      expect(s.registry.exchange(s.attempt())).toBeNull();
      s.clock.now += ACCESS_TOKEN_TTL_MS - 5 * 60_000;
      expect(s.registry.verify(x.access_token, REALM, ISSUER)).toBeNull();
      expect(s.registry.verify(y.access_token, REALM, ISSUER)).toBeNull();
      const c = s.registry.exchange(s.attempt())!;
      s.clock.now -= 1;
      expect(s.registry.verify(c.access_token, REALM, ISSUER)).toBeNull();
      s.clock.now += 1;
      expect(s.registry.verify(c.access_token, REALM, ISSUER)).toBeNull();
    } finally {
      s.cleanup();
    }
  });
});

// Real OAuthRouter, Unix HTTP and existing synthetic owner login. The small
// authorized handler is a dispatch/current-grant sentinel, not graph projection
// proof; the actual A1 integration fixture remains a separate gate.
type Answer = FixtureAnswer;
const directRouters = new Map<string, ReturnType<typeof createOAuthRouter>>();
function send(
  socket: string,
  method: string,
  path: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const direct = directRouters.get(socket);
  return direct
    ? directFixtureRequest(direct, method, path, body, headers)
    : unixFixtureRequest(socket, method, path, body, headers);
}
const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const JSON_HEADERS = { "Content-Type": "application/json" };
async function withHttp(
  realSocket: boolean,
  fn: (
    s: ReturnType<typeof stand>,
    socket: string,
    secret: string,
    counts: {
      authorized: number;
      legacy: number;
      lastOwner?: string;
      beforeCurrent?: () => void;
    },
  ) => Promise<void>,
) {
  const s = stand(),
    socket = join(s.root, "s.sock");
  const secret = s.store.createTotpSecret(false, "alice");
  const oauth = new OAuthServer({
    publicUrl: "https://mcp.example.test",
    store: s.store,
    now: () => s.clock.now,
    onError: () => undefined,
  });
  const counts: {
    authorized: number;
    legacy: number;
    lastOwner?: string;
    beforeCurrent?: () => void;
  } = { authorized: 0, legacy: 0 };
  const legacy = async (
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
  ) => {
    counts.legacy++;
    req.resume();
    res.writeHead(500);
    res.end();
  };
  const authorized: import("../../src/mcp/oauth/authServer.js").AuthorizedRealmHandler =
    {
      realm: REALM,
      async handle(req, res, grant, current) {
        counts.authorized++;
        counts.lastOwner = grant.owner ?? undefined;
        req.resume();
        counts.beforeCurrent?.();
        res.writeHead(current() ? 200 : 403);
        res.end();
      },
    };
  const router = createOAuthRouter(
    legacy,
    oauth,
    undefined,
    authorized,
    s.registry,
  );
  let server: Server | undefined;
  try {
    if (realSocket) server = await listenOnSocket(router, socket);
    else directRouters.set(socket, router);
    await fn(s, socket, secret, counts);
  } finally {
    directRouters.delete(socket);
    if (server) await new Promise<void>((done) => server!.close(() => done()));
    s.cleanup();
  }
}
function nativeAuthorize(
  verifier: string,
  state: string,
  overrides: Record<string, string> = {},
): URLSearchParams {
  return new URLSearchParams({
    client_id: CLIENT,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge_method: "S256",
    state,
    code_challenge: pkceChallenge(verifier),
    resource: RESOURCE,
    scope: NATIVE_READ_SCOPE,
    ...overrides,
  });
}
async function nativeCode(
  s: ReturnType<typeof stand>,
  socket: string,
  secret: string,
) {
  s.clock.now += 30_000;
  const verifier = randomToken(32),
    state = randomToken(32),
    params = nativeAuthorize(verifier, state);
  const page = await send(socket, "GET", "/p/projected/authorize?" + params);
  expect(page.status).toBe(200);
  expect(page.headers["content-security-policy"]).toContain(
    "form-action 'self';",
  );
  expect(page.headers["referrer-policy"]).toBe("no-referrer");
  const txn = /name="txn" value="([^"]+)"/.exec(page.body)?.[1];
  expect(txn).toBeDefined();
  const code = hotp(base32Decode(secret), totpStep(s.clock.now));
  const reply = await send(
    socket,
    "POST",
    "/p/projected/authorize/totp",
    new URLSearchParams({ txn: txn!, code }).toString(),
    FORM,
  );
  // Native TOTP uses a same-origin form and a nonce-script callback page,
  // not a widened custom-scheme form-action. OS navigation remains unverified.
  expect(reply.status).toBe(200);
  expect(reply.headers["content-security-policy"]).toContain(
    "form-action 'self';",
  );
  expect(reply.headers["referrer-policy"]).toBe("no-referrer");
  const callback = /location\.replace\((".*?")\)/.exec(reply.body)?.[1];
  expect(callback).toBeDefined();
  const url = new URL(JSON.parse(callback!));
  expect(url.protocol).toBe("com.example.native:");
  expect(url.pathname).toBe("/oauth/callback");
  expect(url.searchParams.get("state")).toBe(state);
  expect(url.searchParams.get("iss")).toBe(ISSUER);
  const fields = {
    grant_type: "authorization_code",
    client_id: CLIENT,
    redirect_uri: REDIRECT,
    resource: RESOURCE,
    scope: NATIVE_READ_SCOPE,
    code_verifier: verifier,
    code: url.searchParams.get("code")!,
  };
  expect(fields.code).toBeTruthy();
  return { fields, state, secret, verifier };
}
describe.each([
  ["in-process", false],
  ["real Unix HTTP", true],
] as const)(
  "native OAuth %s dispatch @req:87d4eb6d-e0d6-5ba0-ab6a-fc2cd504a4e1",
  (_name, realSocket) => {
    it("N8 exact opt-in metadata and public DCR remains unchanged", async () => {
      await withHttp(realSocket, async (s, socket) => {
        const meta = await send(
          socket,
          "GET",
          "/.well-known/oauth-authorization-server/p/projected",
        );
        expect(meta.status).toBe(200);
        expect(JSON.parse(meta.body)).toMatchObject({
          issuer: ISSUER,
          authorization_response_iss_parameter_supported: true,
          scopes_supported: [NATIVE_READ_SCOPE],
          grant_types_supported: ["authorization_code", "refresh_token"],
          exocortex_native_read_v1: {
            version: 1,
            mode: "access_token_only",
            scope: NATIVE_READ_SCOPE,
          },
        });
        const resource = await send(
          socket,
          "GET",
          "/.well-known/oauth-protected-resource/p/projected/mcp",
        );
        expect(JSON.parse(resource.body)).toMatchObject({
          resource: RESOURCE,
          scopes_supported: [NATIVE_READ_SCOPE],
        });
        const legacy = await send(
          socket,
          "GET",
          "/.well-known/oauth-authorization-server",
        );
        expect(JSON.parse(legacy.body)).not.toHaveProperty(
          "exocortex_native_read_v1",
        );
        expect(JSON.parse(legacy.body)).not.toHaveProperty(
          "authorization_response_iss_parameter_supported",
        );
        const denied = await send(
          socket,
          "POST",
          "/p/projected/register",
          JSON.stringify({ redirect_uris: [REDIRECT] }),
          JSON_HEADERS,
        );
        expect(denied.status).toBe(400);
        expect(existsSync(join(s.dir, STATE_FILES.clients))).toBe(false);
        const allowed = await send(
          socket,
          "POST",
          "/p/projected/register",
          JSON.stringify({ redirect_uris: [CLAUDE_CALLBACK] }),
          JSON_HEADERS,
        );
        expect(allowed.status).toBe(201);
      });
    });
    it("N9 exact native fields before sign-in; wrong/duplicate/other realm no prompt", async () => {
      await withHttp(realSocket, async (_s, socket) => {
        const f = randomToken(32),
          state = randomToken(32);
        const invalid: Record<string, string>[] = [
          { scope: "" },
          { scope: NATIVE_READ_SCOPE + " write" },
          { resource: ISSUER },
          { redirect_uri: REDIRECT.replace("callback", "%63allback") },
          { code_challenge_method: "plain" },
          { state: "" },
        ];
        for (const o of invalid) {
          const bad = await send(
            socket,
            "GET",
            "/p/projected/authorize?" + nativeAuthorize(f, state, o),
          );
          expect(bad.status).toBe(400);
          expect(bad.body).not.toContain('name="txn"');
        }
        const duplicate = nativeAuthorize(f, state);
        duplicate.append("state", state);
        expect(
          (await send(socket, "GET", "/p/projected/authorize?" + duplicate))
            .status,
        ).toBe(400);
        expect(
          (await send(socket, "GET", "/authorize?" + nativeAuthorize(f, state)))
            .status,
        ).toBe(400);
      });
    });
    it("N11 legacy public client in opted-in issuer keeps code/refresh compatibility with additive iss", async () => {
      await withHttp(realSocket, async (s, socket, secret) => {
        const registration = await send(
          socket,
          "POST",
          "/p/projected/register",
          JSON.stringify({ redirect_uris: [CLAUDE_CALLBACK] }),
          JSON_HEADERS,
        );
        expect(registration.status).toBe(201);
        const client_id = JSON.parse(registration.body).client_id,
          state = "legacy-state",
          verifier = randomToken(32);
        const p = new URLSearchParams({
          client_id,
          redirect_uri: CLAUDE_CALLBACK,
          response_type: "code",
          code_challenge_method: "S256",
          state,
          code_challenge: pkceChallenge(verifier),
          resource: RESOURCE,
        });
        const page = await send(socket, "GET", "/p/projected/authorize?" + p);
        expect(page.status).toBe(200);
        expect(page.headers["content-security-policy"]).toContain(
          "form-action 'self' https://claude.ai;",
        );
        const txn = /name="txn" value="([^"]+)"/.exec(page.body)![1];
        const login = await send(
          socket,
          "POST",
          "/p/projected/authorize/totp",
          new URLSearchParams({
            txn,
            code: hotp(base32Decode(secret), totpStep(s.clock.now)),
          }).toString(),
          FORM,
        );
        expect(login.status).toBe(302);
        const callback = new URL(String(login.headers.location));
        expect(callback.origin + callback.pathname).toBe(CLAUDE_CALLBACK);
        expect(callback.searchParams.get("state")).toBe(state);
        expect(callback.searchParams.get("iss")).toBe(ISSUER);
        const result = await send(
          socket,
          "POST",
          "/p/projected/token",
          new URLSearchParams({
            grant_type: "authorization_code",
            client_id,
            redirect_uri: CLAUDE_CALLBACK,
            resource: RESOURCE,
            code_verifier: verifier,
            code: callback.searchParams.get("code")!,
          }).toString(),
          FORM,
        );
        expect(result.status).toBe(200);
        const claim = JSON.parse(result.body);
        expect(Object.keys(claim).sort()).toEqual([
          "access_token",
          "expires_in",
          "refresh_token",
          "token_type",
        ]);
        const rotated = await send(
          socket,
          "POST",
          "/p/projected/token",
          new URLSearchParams({
            grant_type: "refresh_token",
            client_id,
            refresh_token: claim.refresh_token,
            resource: RESOURCE,
          }).toString(),
          FORM,
        );
        expect(rotated.status).toBe(200);
        expect(JSON.parse(rotated.body).refresh_token).not.toBe(
          claim.refresh_token,
        );
        p.set("response_type", "unsupported");
        const error = await send(socket, "GET", "/p/projected/authorize?" + p);
        expect(error.status).toBe(302);
        expect(
          new URL(String(error.headers.location)).searchParams.get("iss"),
        ).toBe(ISSUER);
        const original = await send(socket, "GET", "/authorize?" + p);
        expect(original.status).toBe(302);
        expect(
          new URL(String(original.headers.location)).searchParams.has("iss"),
        ).toBe(false);
      });
    });
    it("N12 synthetic software passkey owner differs, actual signature verification, native read current check and revocation", async () => {
      await withHttp(realSocket, async (s, socket, secret, counts) => {
        // Private key exists only in this process as a disposable software
        // authenticator. No enrollment or connected identity.
        const keys = generateKeyPairSync("ec", { namedCurve: "P-256" }),
          id = randomToken(32);
        s.store.addPasskey(
          { id, jwk: keys.publicKey.export({ format: "jwk" }), signCount: 0 },
          "bob",
        );
        const alice = await nativeCode(s, socket, secret);
        const aliceGrant = JSON.parse(
          (
            await send(
              socket,
              "POST",
              "/p/projected/token",
              new URLSearchParams(alice.fields).toString(),
              FORM,
            )
          ).body,
        );
        const verifier = randomToken(32),
          state = randomToken(32),
          page = await send(
            socket,
            "GET",
            "/p/projected/authorize?" + nativeAuthorize(verifier, state),
          );
        expect(page.status).toBe(200);
        const cfg = JSON.parse(/const cfg=(\{.*?\});/.exec(page.body)![1]);
        const counter = Buffer.alloc(4);
        counter.writeUInt32BE(1);
        const authenticatorData = Buffer.concat([
          createHash("sha256").update("mcp.example.test").digest(),
          Buffer.from([0x05]),
          counter,
        ]);
        const clientDataJSON = Buffer.from(
          JSON.stringify({
            type: "webauthn.get",
            challenge: cfg.challenge,
            origin: "https://mcp.example.test",
            crossOrigin: false,
          }),
        );
        const signature = sign(
          "sha256",
          Buffer.concat([
            authenticatorData,
            createHash("sha256").update(clientDataJSON).digest(),
          ]),
          keys.privateKey,
        );
        const body = {
          txn: cfg.txn,
          id,
          clientDataJSON: clientDataJSON.toString("base64url"),
          authenticatorData: authenticatorData.toString("base64url"),
          signature: signature.toString("base64url"),
        };
        const login = await send(
          socket,
          "POST",
          "/p/projected/authorize/passkey",
          JSON.stringify(body),
          JSON_HEADERS,
        );
        expect(login.status).toBe(200);
        const callback = new URL(JSON.parse(login.body).redirect);
        expect(callback.searchParams.get("iss")).toBe(ISSUER);
        expect(callback.searchParams.get("state")).toBe(state);
        const result = await send(
          socket,
          "POST",
          "/p/projected/token",
          new URLSearchParams({
            grant_type: "authorization_code",
            client_id: CLIENT,
            redirect_uri: REDIRECT,
            resource: RESOURCE,
            scope: NATIVE_READ_SCOPE,
            code_verifier: verifier,
            code: callback.searchParams.get("code")!,
          }).toString(),
          FORM,
        );
        expect(result.status).toBe(200);
        const bobGrant = JSON.parse(result.body);
        const call = (token: string) =>
          send(socket, "POST", "/p/projected/mcp", "{}", {
            Authorization: "Bearer " + token,
          });
        expect((await call(aliceGrant.access_token)).status).toBe(200);
        expect(counts.lastOwner).toBe("alice");
        expect((await call(bobGrant.access_token)).status).toBe(200);
        expect(counts.lastOwner).toBe("bob");
        counts.beforeCurrent = () =>
          writeFileSync(
            s.config,
            JSON.stringify({
              ...CONFIG,
              redirectUri: "com.example.native:/oauth/other",
            }),
          );
        expect((await call(bobGrant.access_token)).status).toBe(403);
        delete counts.beforeCurrent;
        writeFileSync(s.config, JSON.stringify(CONFIG));
        expect((await call(aliceGrant.access_token)).status).toBe(401);
        expect(counts.legacy).toBe(0);
        // Native refresh always fails even with an access token in its place.
        expect(
          (
            await send(
              socket,
              "POST",
              "/p/projected/token",
              new URLSearchParams({
                grant_type: "refresh_token",
                client_id: CLIENT,
                refresh_token: bobGrant.access_token,
                resource: RESOURCE,
                scope: NATIVE_READ_SCOPE,
              }).toString(),
              FORM,
            )
          ).status,
        ).toBe(400);
      });
    });
    it("N18 HTTP exchange missing/wider scope or wrong resource and unknown-code noise fail closed", async () => {
      await withHttp(realSocket, async (s, socket, secret) => {
        const c = await nativeCode(s, socket, secret);
        const missing = { ...c.fields };
        delete (missing as Partial<typeof missing>).scope;
        expect(
          (
            await send(
              socket,
              "POST",
              "/p/projected/token",
              new URLSearchParams(missing).toString(),
              FORM,
            )
          ).status,
        ).toBe(400);
        const wrong = { ...c.fields, scope: NATIVE_READ_SCOPE + " write" };
        expect(
          (
            await send(
              socket,
              "POST",
              "/p/projected/token",
              new URLSearchParams(wrong).toString(),
              FORM,
            )
          ).status,
        ).toBe(400);
        expect(
          (
            await send(
              socket,
              "POST",
              "/p/projected/token",
              new URLSearchParams(c.fields).toString(),
              FORM,
            )
          ).status,
        ).toBe(400);
        const before = readFileSync(join(s.dir, STATE_FILES.journal));
        const unknown = {
          ...c.fields,
          code: "native-code-v1." + randomToken(),
        };
        expect(
          (
            await send(
              socket,
              "POST",
              "/p/projected/token",
              new URLSearchParams(unknown).toString(),
              FORM,
            )
          ).status,
        ).toBe(400);
        expect(readFileSync(join(s.dir, STATE_FILES.journal))).toEqual(before);
        expect(existsSync(join(s.dir, STATE_FILES.journalNoise))).toBe(true);
        const d = await nativeCode(s, socket, secret);
        expect(
          (
            await send(
              socket,
              "POST",
              "/p/projected/token",
              new URLSearchParams({ ...d.fields, resource: ISSUER }).toString(),
              FORM,
            )
          ).status,
        ).toBe(400);
        expect(existsSync(join(s.dir, STATE_FILES.tokens))).toBe(false);
      });
    });
    it("N22 actual early route realm removal/broken policy denial latches before restoration", async () => {
      for (const broken of [false, true]) {
        await withHttp(realSocket, async (s, socket, secret, counts) => {
          const a = await nativeCode(s, socket, secret);
          const result = await send(
            socket,
            "POST",
            "/p/projected/token",
            new URLSearchParams(a.fields).toString(),
            FORM,
          );
          expect(result.status).toBe(200);
          const token = JSON.parse(result.body).access_token;
          const ordinary = s.store.registerClient(
            [CLAUDE_CALLBACK],
            "synthetic ordinary",
          )!.clientId;
          const old = s.store.issueTokens(ordinary, RESOURCE, {
            owner: "alice",
            profile: REALM,
            authenticatedAt: s.clock.now,
          }).accessToken;
          const call = (bearer: string) =>
            send(socket, "POST", "/p/projected/mcp", "{}", {
              Authorization: "Bearer " + bearer,
            });
          expect((await call(token)).status).toBe(200);
          const next = broken
            ? "{"
            : JSON.stringify({
                ...POLICY,
                profiles: { old: POLICY.profiles.old },
              });
          writeFileSync(s.policy, next);
          expect((await call(token)).status).toBe(broken ? 401 : 404);
          writeFileSync(s.policy, JSON.stringify(POLICY));
          expect((await call(token)).status).toBe(401);
          expect((await call(old)).status).toBe(200); // legacy ordinary grant unchanged
          expect(counts.legacy).toBe(0);
        });
      }
    });
    it("N10 actual synthetic TOTP callback + exchange, exact A1-only dispatch, concurrent code reuse refuses", async () => {
      await withHttp(realSocket, async (s, socket, secret, counts) => {
        const c = await nativeCode(s, socket, secret);
        const body = new URLSearchParams(c.fields).toString();
        const pair = await Promise.all([
          send(socket, "POST", "/p/projected/token", body, FORM),
          send(socket, "POST", "/p/projected/token", body, FORM),
        ]);
        expect(pair.map((x) => x.status).sort()).toEqual([200, 400]);
        const token = JSON.parse(
          pair.find((x) => x.status === 200)!.body,
        ).access_token;
        expect(
          (
            await send(socket, "POST", "/p/projected/mcp", "{}", {
              Authorization: "Bearer " + token,
            })
          ).status,
        ).toBe(401);
        const d = await nativeCode(s, socket, secret);
        const success = await send(
          socket,
          "POST",
          "/p/projected/token",
          new URLSearchParams(d.fields).toString(),
          FORM,
        );
        expect(success.status).toBe(200);
        const claim = JSON.parse(success.body);
        expect(claim).toMatchObject({
          resource: RESOURCE,
          scope: NATIVE_READ_SCOPE,
          token_type: "Bearer",
        });
        expect(claim).not.toHaveProperty("refresh_token");
        expect(
          (
            await send(socket, "POST", "/p/projected/mcp", "{}", {
              Authorization: "Bearer " + claim.access_token,
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await send(socket, "POST", "/mcp", "{}", {
              Authorization: "Bearer " + claim.access_token,
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await send(socket, "POST", "/p/old/mcp", "{}", {
              Authorization: "Bearer " + claim.access_token,
            })
          ).status,
        ).toBe(401);
        expect(counts).toEqual({
          authorized: 1,
          legacy: 0,
          lastOwner: "alice",
        });
        expect(existsSync(join(s.dir, STATE_FILES.tokens))).toBe(false);
        expect(existsSync(join(s.dir, STATE_FILES.clients))).toBe(false);
        const logs = [STATE_FILES.journal, STATE_FILES.journalNoise]
          .filter((f) => existsSync(join(s.dir, f)))
          .map((f) => readFileSync(join(s.dir, f), "utf8"))
          .join("\n");
        for (const sensitive of [
          secret,
          d.state,
          d.verifier,
          d.fields.code,
          claim.access_token,
          token,
        ])
          expect(logs).not.toContain(sensitive);
      });
    });
  },
);
