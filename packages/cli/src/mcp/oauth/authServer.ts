/**
 * OAuth 2.1 authorisation of `exocortex mcp --http` (req 4153eb29; the MCP
 * endpoint itself is req 91151e0c).
 *
 * The authorisation server lives in the same process, on the public base URL
 * given at start. Two layouts:
 *
 * - **Origin** (`https://host`): the protected resource is `<public-url>/mcp`,
 *   every path below is at the root of the origin.
 * - **Path** (`https://host/mcp`): a proxy that removes the path mounts the
 *   server under it (Tailscale Funnel `--set-path`), so the requests arrive
 *   without it. The protected resource is the public URL itself and arrives as
 *   `/`; the issuer is the public URL, so its RFC 8414 path-inserted metadata
 *   (`<origin>/.well-known/oauth-authorization-server/<path>`) lies at the
 *   host root, which another service owns; clients that follow the MCP order
 *   then read `<public-url>/.well-known/openid-configuration`, served here.
 *
 * Requests are routed by (the arriving) path:
 *
 * - the MCP endpoint — `/mcp`, or `/` in the path layout. Without a valid
 *   access token for this resource it answers 401 with
 *   `WWW-Authenticate: Bearer resource_metadata=…` before reading the body, so
 *   the CLI is never run for it.
 * - `/.well-known/oauth-protected-resource` (in the origin layout also with
 *   the `/mcp` suffix the connector tries first) and
 *   `/.well-known/oauth-authorization-server`; in the path layout also
 *   `/.well-known/openid-configuration` and its empty key set
 *   `/.well-known/jwks.json` (no ID token is ever issued).
 * - `/register` — dynamic client registration (RFC 7591), public clients only,
 *   redirect URIs limited to Claude's callback and http loopback.
 * - `/authorize` (+ `/authorize/totp`, `/authorize/passkey`) — PKCE S256,
 *   login by passkey (WebAuthn, user verification) or TOTP, attempt limits.
 * - `/token` — code exchange and refresh rotation.
 * - `/enrol` (+ `/enrol/options`) — passkey enrolment, only with a one-time
 *   link created by `exocortex mcp-auth passkey-link`.
 * - anything else — 404.
 *
 * A sign-in in progress is stateless: its handle (`txn`) is sealed with an HMAC
 * key of this process, so a flood of authorisations has no table to fill.
 * Authorisation codes, used sign-ins and failure counts live in memory (minutes); tokens,
 * clients, the TOTP secret and passkeys live in the {@link AuthStore}.
 *
 * Owners and profiles (req bea88451). With an access policy (`access.json` in
 * the auth state) each profile is a realm of its own under `<public-url>/p/<profile>`:
 * its issuer, its resource `<…>/p/<profile>/mcp`, every endpoint above under that
 * prefix (passkey enrolment stays at the legacy address), and under an origin the
 * path-inserted root documents of RFC 8414 and RFC 9728. A realm is a view of this
 * server ({@link OAuthServer.locate}) with its own issuer, resource and paths; the
 * profile comes from the path only and is sealed in the sign-in handle and the
 * code. The owner of a token family is the owner of the passkey or TOTP secret
 * that signed in, admitted to the realm's profile. The addresses without `/p/`
 * are the legacy realm, of the legacy profile. Without a policy nothing changes.
 */
import type { IncomingMessage, ServerResponse } from "http";
import { AuthStore, type JournalEntry, type AccessGrant } from "./authState.js";
import { NativeReadRegistry, NATIVE_READ_SCOPE } from "./nativeRead.js";
import { base64url, constantTimeEqual, fromBase64url, isPkceVerifier, pkceChallenge, randomToken, tokenHash } from "./crypto.js";
import { verifyAssertion, verifyRegistration } from "./webauthn.js";
import { POLICY_NAME, isAdmitted, type AccessPolicy } from "./accessPolicy.js";
import { createHmac, randomBytes } from "crypto";

/** The only hosted callback the connector uses. */
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
/** Lifetime of an authorisation code. */
export const CODE_TTL_MS = 5 * 60_000;
/** Lifetime of a pending login (the page between /authorize and the code). */
export const AUTHORIZATION_TTL_MS = 10 * 60_000;
/** Failed logins allowed within one authorisation; then it is dropped. */
export const MAX_FAILURES_PER_AUTHORIZATION = 5;
/** Sign-ins whose failures are tracked at once; the oldest entry gives way (it only gives back a few passkey tries, which cannot be guessed). */
export const MAX_TRACKED_FAILED_SIGN_INS = 1000;
/** Body limit of the form and JSON endpoints. */
export const MAX_FORM_BYTES = 16 * 1024;
/** Redirect URIs one client may register. */
export const MAX_REDIRECT_URIS = 5;

/** Under an origin, the path-inserted documents of a profile realm at the root (RFC 8414, RFC 9728): document path, profile. */
const ROOT_DOCUMENTS = [/^(\/\.well-known\/oauth-authorization-server)\/p\/([^/]+)$/, /^(\/\.well-known\/oauth-protected-resource)\/p\/([^/]+)\/mcp$/];

/** What a sign-in at a realm other than the one that opened it is told. */
const OTHER_REALM_MESSAGE = "This sign-in was opened at another address (invalid_grant); start again from your client.";

/** A path of the public URL: one or more segments of unreserved characters, no trailing slash. */
const PUBLIC_PATH = /^(?:\/[A-Za-z0-9._~-]+)+$/;

/**
 * Validate the public base URL: https (or http on a loopback host, for local
 * use), without query, fragment or credentials; either an origin, or an origin
 * with a path (segments of unreserved characters, no trailing slash, no
 * percent-encoding; `.` and `..` segments are already resolved by the URL
 * parser) under which a proxy that removes the path mounts the server.
 * Returns the origin, or the origin followed by the path.
 */
export function parsePublicUrl(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("--public-url must be an absolute URL such as https://host.example");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("--public-url must use https (http only on localhost or 127.0.0.1)");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new Error("--public-url must be an origin or an origin with a path, without query, fragment or credentials");
  }
  if (url.pathname === "/") return url.origin;
  if (!PUBLIC_PATH.test(url.pathname)) {
    throw new Error("--public-url path must be segments of letters, digits, . _ ~ - without a trailing slash, such as https://host.example/mcp");
  }
  return `${url.origin}${url.pathname}`;
}

/** Whether `uri` may be registered: Claude's callback, or http on localhost / 127.0.0.1 with any port. */
export function isAllowedRedirectUri(uri: string): boolean {
  if (uri === CLAUDE_CALLBACK) return true;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol !== "http:") return false;
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return false;
  return url.username === "" && url.password === "" && !uri.includes("#");
}

/** Whether a requested redirect URI matches a registered one; for loopback the port is not compared. */
export function redirectUriMatches(registered: string, requested: string): boolean {
  if (registered === CLAUDE_CALLBACK || requested === CLAUDE_CALLBACK) return registered === requested;
  let left: URL;
  let right: URL;
  try {
    left = new URL(registered);
    right = new URL(requested);
  } catch {
    return false;
  }
  if (!isAllowedRedirectUri(requested)) return false;
  return left.protocol === right.protocol && left.hostname === right.hostname && left.pathname === right.pathname && left.search === right.search;
}

/** A sign-in in progress, carried by its sealed handle (`txn`), not stored. */
interface PendingAuthorization {
  nonce: string;
  clientId: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  createdAt: number;
  /** WebAuthn challenge of this sign-in, derived from its nonce. */
  challenge: string;
  /** Resource of the realm whose /authorize opened the sign-in (req bea88451). */
  resource: string;
  /** Present only on the versioned native bootstrap handle. */
  nativeRevision?: string;
}

interface CodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  issuedAt: number;
  expiresAt: number;
  used: boolean;
  family: string | null;
  /** Whether the reuse of this code is already in the security journal. */
  reuseReported: boolean;
  /** Resource of the realm that issued the code; it is exchanged only there (req bea88451). */
  resource: string;
  /** Owner and profile of the sign-in, under an access policy. */
  owner?: string;
  profile?: string;
  /** Moment of the sign-in. */
  authenticatedAt: number;
}

/** Where a request path leads: a realm (this server or a profile view of it) and the path within it. */
export type LocatedPath =
  | { kind: "realm"; server: OAuthServer; path: string }
  | { kind: "none" }
  /** A profile path while the access policy cannot be read: fail closed. */
  | { kind: "broken"; server: OAuthServer; path: string };

export interface OAuthServerOptions {
  publicUrl: string;
  store: AuthStore;
  now?: () => number;
  /** Where internal errors go (the HTTP answer never carries them); default stderr. */
  onError?: (message: string) => void;
}

function htmlEscape(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** JSON for a `<script type="application/json">` block: `<` is escaped so it cannot close the element. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(text)),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(text);
}

function readSmallBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limit) {
        settled = true;
        req.off("data", onData);
        req.pause();
        resolvePromise(null);
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => {
      if (!settled) resolvePromise(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}

const BASE_STYLE =
  "body{font-family:-apple-system,system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;line-height:1.4}" +
  "button,input{font-size:1.1rem;padding:.6rem;width:100%;box-sizing:border-box;margin:.4rem 0}" +
  ".err{color:#b00020}.muted{color:#666;font-size:.9rem}";

export class OAuthServer {
  /** The public URL: issuer of this server and base of every URL it publishes. */
  readonly issuer: string;
  /** Origin of the public URL: what a browser puts in `origin` of a passkey ceremony. */
  readonly origin: string;
  /** Path of the public URL (`""` for an origin); the browser pages address the endpoints under it. */
  readonly basePath: string;
  /** Path the MCP endpoint arrives at: `/mcp` under an origin, `/` under a path (the proxy removed it). */
  readonly mcpPath: string;
  readonly resource: string;
  readonly resourceMetadataUrl: string;
  readonly rpId: string;
  /** Profile of this realm (req bea88451); `null` on the legacy realm, the server itself. */
  readonly profile: string | null = null;
  /** Whether this realm opens the legacy profile: the legacy realm, and the legacy profile's own path. */
  readonly legacyProfile: boolean = true;
  private readonly store: AuthStore;
  private readonly now: () => number;
  private readonly onError: (message: string) => void;
  /** Only bind through the explicitly opted-in protected A1 router. */
  private nativeRead?: NativeReadRegistry;
  /** Key that seals sign-in handles; a restart drops the sign-ins in progress. */
  private readonly signInKey = randomBytes(32);
  /** Sign-ins that issued a code (a handle is used once). Only successful logins add here. */
  private readonly completedSignIns = new Map<string, number>();
  /** Token families whose failed refresh is already in the security journal (capped like the sign-in failures). */
  private readonly reportedFamilies = new Set<string>();
  /** Failed attempts per sign-in, capped at {@link MAX_TRACKED_FAILED_SIGN_INS}. */
  private readonly signInFailures = new Map<string, { count: number; expiresAt: number }>();
  private readonly codes = new Map<string, CodeRecord>();
  private readonly enrolChallenges = new Map<string, { challenge: string; expiresAt: number }>();

  constructor(options: OAuthServerOptions) {
    this.issuer = parsePublicUrl(options.publicUrl);
    const url = new URL(this.issuer);
    this.origin = url.origin;
    this.basePath = this.issuer.slice(this.origin.length);
    // Under a path the public URL itself is the resource: the address the user enters in the client.
    this.mcpPath = this.basePath === "" ? "/mcp" : "/";
    this.resource = this.basePath === "" ? `${this.issuer}/mcp` : this.issuer;
    this.resourceMetadataUrl = `${this.issuer}/.well-known/oauth-protected-resource`;
    this.rpId = url.hostname;
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.onError = options.onError ?? ((message) => void process.stderr.write(`exocortex mcp: ${message}\n`));
  }

  private journal(entry: JournalEntry): void {
    try {
      // A line of a profile realm names the profile (and the owner, once known); legacy lines stay as they were.
      this.store.journal(this.profile === null ? entry : { ...entry, profile: this.profile });
    } catch {
      // The journal must not turn a login into a failure.
    }
  }

  // ------------------------------------------------------------ realms

  /** Bind only the exact protected realm. No native mode through generic handlers. */
  bindNativeRead(
    registry: NativeReadRegistry | undefined,
    authorizedRealm: string | undefined,
  ): void {
    if (this.nativeRead !== undefined) throw new Error("native read registry already bound");
    if (registry === undefined) return;
    if (
      this.profile !== null ||
      !authorizedRealm ||
      !registry.isBoundTo(
        this.store,
        authorizedRealm,
        this.issuer + "/p/" + authorizedRealm,
      )
    ) {
      throw new Error(
        "native read registry requires exact authorized A1 realm",
      );
    }
    this.nativeRead = registry;
  }
  /** A configured issuer emits RFC 9207 iss even if its native client has since
   * been disabled. Non-opted-in issuers retain their exact legacy responses. */
  private nativeIssuer(): boolean {
    return (
      this.nativeRead !== undefined &&
      !this.legacyProfile &&
      this.nativeRead.realm === this.profile &&
      this.nativeRead.issuer === this.issuer
    );
  }
  private currentNativeClient() {
    return this.nativeIssuer()
      ? this.nativeRead!.currentClient(this.profile, this.issuer)
      : null;
  }

  /** The view of this server for the realm of `profile`: its issuer, resource and paths under `/p/<profile>`. */
  private forProfile(profile: string, legacyProfile: boolean): OAuthServer {
    const issuer = `${this.issuer}/p/${profile}`;
    const view = Object.create(this) as OAuthServer;
    Object.defineProperties(view, {
      profile: { value: profile },
      legacyProfile: { value: legacyProfile },
      issuer: { value: issuer },
      basePath: { value: `${this.basePath}/p/${profile}` },
      mcpPath: { value: "/mcp" },
      resource: { value: `${issuer}/mcp` },
      resourceMetadataUrl: { value: `${issuer}/.well-known/oauth-protected-resource` },
    });
    return view;
  }

  /**
   * The realm a request path belongs to and the path within it (req bea88451):
   * `/p/<profile>/…` is the realm of a profile the access policy names (else
   * `none`); under an origin also the path-inserted root documents of a profile;
   * every other path is the legacy realm. A profile path while the policy cannot
   * be read is `broken`: the caller fails closed.
   */
  locate(path: string): LocatedPath {
    if (this.profile !== null) return { kind: "none" };
    // The native instance observes trusted state before even an early route
    // refusal; legacy responses and persisted token semantics are untouched.
    this.nativeRead?.observeCurrentState();
    let profile: string;
    let rest: string;
    const inserted = this.basePath === "" ? ROOT_DOCUMENTS.map((pattern) => pattern.exec(path)).find((match) => match !== null) : undefined;
    if (inserted !== undefined && inserted !== null) {
      rest = inserted[1];
      profile = inserted[2];
    } else if (path.startsWith("/p/")) {
      const slash = path.indexOf("/", 3);
      profile = slash === -1 ? path.slice(3) : path.slice(3, slash);
      rest = slash === -1 ? "" : path.slice(slash);
    } else {
      return { kind: "realm", server: this, path };
    }
    if (!POLICY_NAME.test(profile)) return { kind: "none" };
    let policy: AccessPolicy;
    try {
      policy = this.store.policy();
    } catch {
      this.nativeRead?.observeInvalidPolicy();
      return { kind: "broken", server: this.forProfile(profile, false), path: rest };
    }
    this.nativeRead?.observePolicy(policy);
    if (!policy.explicit || !Object.prototype.hasOwnProperty.call(policy.profiles, profile)) return { kind: "none" };
    return { kind: "realm", server: this.forProfile(profile, profile === policy.legacy?.profile), path: rest };
  }

  /** Owner of a credential under `policy`: its own, else the legacy owner; without an access policy only its own (a credential of req 4153eb29 has none). */
  private ownerOf(owner: string | undefined, policy: AccessPolicy): string | undefined {
    return policy.explicit ? (owner ?? policy.legacy?.owner) : owner;
  }

  /** Whether `owner` may sign in here: always without an access policy (req 4153eb29), else when admitted to this realm's profile. */
  private admits(owner: string | undefined, policy: AccessPolicy): boolean {
    return !policy.explicit || isAdmitted(policy, owner, this.profile ?? policy.legacy?.profile);
  }

  /**
   * Whether a credential (its recorded owner, `raw`) may sign in here. Without an
   * access policy only a credential without an owner does: one with an owner exists
   * because a policy named it, so while access.json is missing it signs in nowhere.
   */
  private admitsCredential(raw: string | undefined, policy: AccessPolicy): boolean {
    return policy.explicit ? this.admits(this.ownerOf(raw, policy), policy) : raw === undefined;
  }

  /** Owner and profile a sign-in by `owner` here grants; none without an access policy. */
  private grantFor(owner: string | undefined, policy: AccessPolicy): { owner: string; profile: string } | undefined {
    const profile = this.profile ?? policy.legacy?.profile;
    return policy.explicit && owner !== undefined && profile !== undefined ? { owner, profile } : undefined;
  }

  // ------------------------------------------------------------ protected resource

  /**
   * Check the bearer token of an MCP request. On failure the 401 is sent here,
   * before anything reads the body, and the connection is closed after it.
   */
  checkBearer(req: IncomingMessage, res: ServerResponse): boolean {
    return this.authenticateBearer(req, res) !== null;
  }

  /** Obtain the trusted grant without sending any response; used to recheck
   * an opt-in read projection just before output release. */
  currentGrant(req: IncomingMessage, allowNative = false): AccessGrant | null {
    const header = req.headers.authorization;
    const match =
      typeof header === "string"
        ? /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i.exec(header)
        : null;
    try {
      const token = match?.[1] ?? "";
      if (NativeReadRegistry.hasNativeAccessNamespace(token)) {
        return allowNative && this.nativeIssuer()
          ? this.nativeRead!.verify(token, this.profile, this.issuer)
          : null;
      }
      return this.store.verifyAccess(token, this.resource, this.profile);
    } catch {
      return null;
    }
  }

  authenticateBearer(
    req: IncomingMessage,
    res: ServerResponse,
    allowNative = false,
  ): AccessGrant | null {
    const grant = this.currentGrant(req, allowNative);
    if (grant !== null) return grant;
    const challenge =
      req.headers.authorization === undefined
        ? `Bearer resource_metadata="${this.resourceMetadataUrl}"`
        : `Bearer error="invalid_token", resource_metadata="${this.resourceMetadataUrl}"`;
    res.once("finish", () => req.destroy());
    sendJson(
      res,
      401,
      {
        error: "invalid_token",
        error_description: "A valid access token for this resource is required",
      },
      {
        "WWW-Authenticate": challenge,
        Connection: "close",
      },
    );
    return null;
  }

  // ------------------------------------------------------------ routing

  /** Serve an OAuth endpoint; `false` when the path is not one of them. */
  async handle(path: string, query: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const route = ROUTES[path];
    if (route === undefined) return false;
    // Passkey enrolment stays at the legacy address.
    if (route.legacyOnly === true && this.profile !== null) return false;
    // A route of one layout is no route in the other: its path means something else there.
    if (route.layout !== undefined && route.layout !== (this.basePath === "" ? "origin" : "path")) return false;
    if (!route.methods.includes(req.method ?? "")) {
      req.resume();
      res.writeHead(405, { Allow: route.methods.join(", "), "Content-Length": "0" });
      res.end();
      return true;
    }
    if (String(req.headers.expect ?? "").toLowerCase() === "100-continue") res.writeContinue();
    try {
      // Every OAuth endpoint reads the access policy first: a broken one fails the request closed.
      this.store.policy();
      await route.serve(this, req, res, query);
    } catch (error) {
      if (!res.headersSent) {
        this.onError(`${req.method ?? "?"} ${path}: ${error instanceof Error ? error.message : String(error)}`);
        sendJson(res, 500, { error: "server_error", error_description: "internal error" });
      } else {
        res.end();
      }
    }
    return true;
  }

  // ------------------------------------------------------------ discovery

  protectedResourceMetadata(): Record<string, unknown> {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      bearer_methods_supported: ["header"],
      ...(this.currentNativeClient()
        ? { scopes_supported: [NATIVE_READ_SCOPE] }
        : {}),
      resource_name: this.profile === null ? "Exocortex (read-only)" : `Exocortex: ${this.profile} (read-only)`,
    };
  }

  authorizationServerMetadata(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/authorize`,
      token_endpoint: `${this.issuer}/token`,
      registration_endpoint: `${this.issuer}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      ...(this.nativeIssuer()
        ? { authorization_response_iss_parameter_supported: true }
        : {}),
      ...(this.currentNativeClient()
        ? {
            scopes_supported: [NATIVE_READ_SCOPE],
            exocortex_native_read_v1: {
              version: 1,
              mode: "access_token_only",
              scope: NATIVE_READ_SCOPE,
            },
          }
        : {}),
    };
  }

  /**
   * The same metadata in the OpenID Connect Discovery form, for the path layout:
   * clients that follow the MCP order read it at `<issuer>/.well-known/openid-configuration`
   * when the RFC 8414 path-inserted location at the host root answers 4xx. It adds
   * only the fields such a document requires; no ID token is ever issued, so the key
   * set is empty and the signing algorithm is never used.
   */
  openIdConfiguration(): Record<string, unknown> {
    return {
      ...this.authorizationServerMetadata(),
      jwks_uri: `${this.issuer}/.well-known/jwks.json`,
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
    };
  }

  // ------------------------------------------------------------ registration

  async register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req, res);
    if (body === undefined) return;
    const refuse = (error: string, description: string): void => {
      this.journal({ event: "register", method: null, client: null, outcome: "refused", noise: true });
      sendJson(res, 400, { error, error_description: description });
    };
    const uris = (body as { redirect_uris?: unknown }).redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS || uris.some((uri) => typeof uri !== "string")) {
      refuse("invalid_redirect_uri", "redirect_uris must list 1 to 5 URIs");
      return;
    }
    const redirectUris = uris as string[];
    if (!redirectUris.every((uri) => isAllowedRedirectUri(uri))) {
      refuse("invalid_redirect_uri", `only ${CLAUDE_CALLBACK} and http loopback URIs on localhost or 127.0.0.1 are accepted`);
      return;
    }
    const grantTypes = (body as { grant_types?: unknown }).grant_types;
    if (grantTypes !== undefined && (!Array.isArray(grantTypes) || grantTypes.some((type) => type !== "authorization_code" && type !== "refresh_token"))) {
      refuse("invalid_client_metadata", "grant_types may hold only authorization_code and refresh_token");
      return;
    }
    const responseTypes = (body as { response_types?: unknown }).response_types;
    if (responseTypes !== undefined && (!Array.isArray(responseTypes) || responseTypes.some((type) => type !== "code"))) {
      refuse("invalid_client_metadata", "response_types may hold only code");
      return;
    }
    const rawName = (body as { client_name?: unknown }).client_name;
    const name = typeof rawName === "string" ? rawName.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 100) : null;
    const registered = this.store.registerClient(redirectUris, name);
    if (registered === null) {
      refuse("invalid_client_metadata", "the client limit is reached");
      return;
    }
    this.journal({ event: "register", method: null, client: registered.clientId, outcome: "ok", noise: true });
    // A requested client authentication method is replaced: every client here is public.
    sendJson(res, 201, {
      client_id: registered.clientId,
      client_id_issued_at: Math.floor(registered.createdAt / 1000),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...(name === null ? {} : { client_name: name }),
    });
  }

  // ------------------------------------------------------------ authorisation

  private prune(): void {
    const now = this.now();
    for (const [nonce, expiresAt] of this.completedSignIns) {
      if (expiresAt <= now) this.completedSignIns.delete(nonce);
    }
    for (const [nonce, failures] of this.signInFailures) {
      if (failures.expiresAt <= now) this.signInFailures.delete(nonce);
    }
    for (const [hash, code] of this.codes) {
      if (code.expiresAt <= now) this.codes.delete(hash);
    }
    for (const [hash, enrol] of this.enrolChallenges) {
      if (enrol.expiresAt <= now) this.enrolChallenges.delete(hash);
    }
  }

  private sendPage(res: ServerResponse, status: number, title: string, body: string, nonce: string, script = "", formTarget = ""): void {
    const html =
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${htmlEscape(title)}</title><style nonce="${nonce}">${BASE_STYLE}</style></head><body>${body}` +
      (script === "" ? "" : `<script nonce="${nonce}">${script}</script>`) +
      `</body></html>`;
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(html)),
      "Cache-Control": "no-store",
      // form-action covers the redirect that follows the form: only to this server and the client's redirect origin.
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'${formTarget === "" ? "" : ` ${formTarget}`}; base-uri 'none'; frame-ancestors 'none'`,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(html);
  }

  private errorPage(res: ServerResponse, status: number, message: string): void {
    this.sendPage(res, status, "Sign-in", `<h1>Sign-in</h1><p class="err">${htmlEscape(message)}</p>`, randomToken(16));
  }

  private redirectWith(res: ServerResponse, redirectUri: string, params: Record<string, string | null>): void {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) {
      if (value !== null) url.searchParams.set(key, value);
    }
    if (this.nativeIssuer()) url.searchParams.set("iss", this.issuer);
    res.writeHead(302, { Location: url.toString(), "Cache-Control": "no-store", "Content-Length": "0" });
    res.end();
  }

  async authorize(req: IncomingMessage, res: ServerResponse, query: string): Promise<void> {
    req.resume();
    this.prune();
    const params = new URLSearchParams(query);
    const clientId = params.get("client_id") ?? "";
    if (NativeReadRegistry.hasNativeClientNamespace(clientId)) {
      this.authorizeNative(res, params);
      return;
    }
    const client = clientId === "" ? undefined : this.store.getClient(clientId);
    if (client === undefined) {
      this.errorPage(res, 400, "Unknown client.");
      return;
    }
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!client.redirectUris.some((registered) => redirectUriMatches(registered, redirectUri))) {
      // Never redirect to an address the client did not register.
      this.errorPage(res, 400, "The redirect URI is not registered for this client.");
      return;
    }
    const state = params.get("state");
    if (params.get("response_type") !== "code") {
      this.redirectWith(res, redirectUri, { error: "unsupported_response_type", state });
      return;
    }
    const codeChallenge = params.get("code_challenge") ?? "";
    if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
      this.redirectWith(res, redirectUri, { error: "invalid_request", error_description: "PKCE with S256 is required", state });
      return;
    }
    const resource = params.get("resource");
    if (resource !== null && resource !== this.resource) {
      this.redirectWith(res, redirectUri, { error: "invalid_target", state });
      return;
    }
    const nonce = randomToken(16);
    const createdAt = this.now();
    // The resource of this realm is sealed in the handle: the profile comes from the path, never from the form.
    const txn = this.sealSignIn([nonce, clientId, redirectUri, state, codeChallenge, createdAt, this.resource]);
    const pending: PendingAuthorization = { nonce, clientId, redirectUri, state, codeChallenge, createdAt, challenge: this.mac(`challenge:${nonce}`), resource: this.resource };
    this.loginPage(res, 200, txn, pending, client.name, null);
  }

  private authorizeNative(res: ServerResponse, params: URLSearchParams): void {
    const client = this.currentNativeClient();
    const keys = [
      "client_id",
      "redirect_uri",
      "response_type",
      "state",
      "code_challenge",
      "code_challenge_method",
      "resource",
      "scope",
    ];
    const exact =
      [...params.keys()].length === keys.length &&
      keys.every((key) => params.getAll(key).length === 1);
    const state = params.get("state") ?? "",
      challenge = params.get("code_challenge") ?? "";
    if (
      !client ||
      !exact ||
      params.get("client_id") !== client.clientId ||
      params.get("redirect_uri") !== client.redirectUri ||
      params.get("resource") !== this.resource ||
      params.get("scope") !== NATIVE_READ_SCOPE ||
      params.get("response_type") !== "code" ||
      params.get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(state) ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge)
    ) {
      // No redirect to an invalid/malformed native target; no credential prompt.
      this.errorPage(res, 400, "Native read authorization refused.");
      return;
    }
    const nonce = randomToken(16),
      createdAt = this.now();
    const txn = this.sealSignIn([
      nonce,
      client.clientId,
      client.redirectUri,
      state,
      challenge,
      createdAt,
      this.resource,
      "native-read-v1",
      client.revision,
    ]);
    this.loginPage(
      res,
      200,
      txn,
      {
        nonce,
        clientId: client.clientId,
        redirectUri: client.redirectUri,
        state,
        codeChallenge: challenge,
        createdAt,
        challenge: this.mac(`challenge:${nonce}`),
        resource: this.resource,
        nativeRevision: client.revision,
      },
      "Native Exocortex read client",
      null,
    );
  }

  /** `true` the first time a refresh fails with this key (family, error, presenter). */
  private firstFailure(key: string): boolean {
    if (this.reportedFamilies.has(key)) return false;
    if (this.reportedFamilies.size >= MAX_TRACKED_FAILED_SIGN_INS) this.reportedFamilies.delete(this.reportedFamilies.values().next().value as string);
    this.reportedFamilies.add(key);
    return true;
  }

  private mac(text: string): string {
    return base64url(createHmac("sha256", this.signInKey).update(text).digest());
  }

  private sealSignIn(
    fields:
      | [string, string, string, string | null, string, number, string]
      | [
          string,
          string,
          string,
          string,
          string,
          number,
          string,
          "native-read-v1",
          string,
        ],
  ): string {
    const payload = base64url(Buffer.from(JSON.stringify(fields), "utf8"));
    return `${payload}.${this.mac(`txn:${payload}`)}`;
  }

  /** The sign-in a handle carries, when its seal holds, it has not expired, issued no code yet and is not dropped. */
  private openSignIn(txn: string): PendingAuthorization | undefined {
    this.prune();
    const dot = txn.indexOf(".");
    if (dot <= 0) return undefined;
    const payload = txn.slice(0, dot);
    // The prefixes keep a seal and a passkey challenge (`challenge:<nonce>`) apart.
    if (!constantTimeEqual(txn.slice(dot + 1), this.mac(`txn:${payload}`))) return undefined;
    let fields: unknown;
    try {
      fields = JSON.parse((fromBase64url(payload) ?? Buffer.alloc(0)).toString("utf8"));
    } catch {
      return undefined;
    }
    if (!Array.isArray(fields) || (fields.length !== 7 && fields.length !== 9))
      return undefined;
    const [
      nonce,
      clientId,
      redirectUri,
      state,
      codeChallenge,
      createdAt,
      resource,
      mode,
      revision,
    ] = fields as unknown[];
    if (
      typeof nonce !== "string" ||
      typeof clientId !== "string" ||
      typeof redirectUri !== "string"
    )
      return undefined;
    if (
      (state !== null && typeof state !== "string") ||
      typeof codeChallenge !== "string" ||
      typeof createdAt !== "number"
    )
      return undefined;
    if (typeof resource !== "string") return undefined;
    if (createdAt + AUTHORIZATION_TTL_MS <= this.now()) return undefined;
    if (this.completedSignIns.has(nonce)) return undefined;
    if (
      (this.signInFailures.get(nonce)?.count ?? 0) >=
      MAX_FAILURES_PER_AUTHORIZATION
    )
      return undefined;
    if (fields.length === 9) {
      if (
        mode !== "native-read-v1" ||
        typeof revision !== "string" ||
        !NativeReadRegistry.isNativeClient(clientId) ||
        typeof state !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(state)
      )
        return undefined;
    } else if (NativeReadRegistry.hasNativeClientNamespace(clientId))
      return undefined;
    return {
      nonce,
      clientId,
      redirectUri,
      state,
      codeChallenge,
      createdAt,
      challenge: this.mac(`challenge:${nonce}`),
      resource,
      ...(typeof revision === "string" ? { nativeRevision: revision } : {}),
    };
  }

  private loginPage(res: ServerResponse, status: number, txn: string, pending: PendingAuthorization, clientName: string | null, error: string | null): void {
    const nonce = randomToken(16);
    const passkeys = this.store.listPasskeys();
    const policy = this.store.policy();
    // The code form is offered only where the owner of the TOTP secret may sign in.
    const hasTotp = this.store.hasTotp() && this.admitsCredential(this.store.totpOwner(), policy);
    const target = new URL(pending.redirectUri);
    const parts = [
      `<h1>Sign in to Exocortex</h1>`,
      `<p class="muted">${htmlEscape(clientName ?? "A client")} asks for read-only access; you will return to ${htmlEscape(pending.nativeRevision === undefined ? target.host : target.protocol.slice(0, -1))}.</p>`,
      this.profile === null ? "" : `<p class="muted">Profile: <b>${htmlEscape(this.profile)}</b></p>`,
      error === null ? "" : `<p class="err">${htmlEscape(error)}</p>`,
    ];
    if (passkeys.length > 0) {
      parts.push(`<button id="passkey" type="button">Sign in with a passkey</button><p class="err" id="msg"></p>`);
    }
    if (hasTotp) {
      parts.push(
        `<form method="post" action="${htmlEscape(this.basePath)}/authorize/totp"><input type="hidden" name="txn" value="${htmlEscape(txn)}">` +
          `<input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" placeholder="6-digit code" required>` +
          `<button type="submit">Sign in with a code</button></form>`,
      );
    }
    if (passkeys.length === 0 && !hasTotp) {
      parts.push(`<p class="err">No sign-in method is enrolled. Run exocortex mcp-auth totp-enrol or passkey-link.</p>`);
    }
    const script =
      passkeys.length === 0
        ? ""
        : // A discoverable-credential sign-in: no credential id is listed, so nobody's passkeys are shown.
          `const cfg=${scriptJson({ txn, challenge: pending.challenge, rpId: this.rpId, base: this.basePath })};` +
          PASSKEY_LOGIN_SCRIPT;
    // Native TOTP posts to the existing same-origin endpoint. Its success page
    // navigates to the exact validated callback without weakening form-action.
    this.sendPage(
      res,
      status,
      "Sign in to Exocortex",
      parts.join(""),
      nonce,
      script,
      pending.nativeRevision === undefined ? target.origin : "",
    );
  }

  /** The sign-in a handle carries; `other-realm` when it was opened at another realm's /authorize. */
  private takePending(txn: string): PendingAuthorization | "other-realm" | undefined {
    const pending = txn === "" ? undefined : this.openSignIn(txn);
    if (pending !== undefined && pending.resource !== this.resource) return "other-realm";
    if (pending?.nativeRevision !== undefined) {
      const client = this.currentNativeClient();
      if (
        !client ||
        pending.nativeRevision !== client.revision ||
        pending.clientId !== client.clientId ||
        pending.redirectUri !== client.redirectUri
      )
        return undefined;
    }
    return pending;
  }

  private issueCode(
    pending: PendingAuthorization,
    grant?: { owner: string; profile: string },
  ): string | null {
    this.completedSignIns.set(
      pending.nonce,
      pending.createdAt + AUTHORIZATION_TTL_MS,
    );
    this.signInFailures.delete(pending.nonce);
    if (pending.nativeRevision !== undefined) {
      const client = this.currentNativeClient();
      if (
        !client ||
        client.revision !== pending.nativeRevision ||
        grant?.profile !== this.profile
      )
        return null;
      const code = this.nativeRead!.issue({
        clientId: pending.clientId,
        redirectUri: pending.redirectUri,
        resource: pending.resource,
        scope: NATIVE_READ_SCOPE,
        challenge: pending.codeChallenge,
        owner: grant.owner,
        authenticatedAt: this.now(),
        revision: client.revision,
      });
      if (!code) return null;
      const callback = new URL(client.redirectUri);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", pending.state!);
      callback.searchParams.set("iss", this.issuer);
      return callback.toString();
    }
    const code = randomToken(32);
    const now = this.now();
    this.codes.set(tokenHash(code), {
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      issuedAt: now,
      expiresAt: now + CODE_TTL_MS,
      used: false,
      family: null,
      reuseReported: false,
      resource: pending.resource,
      ...(grant === undefined ? {} : { owner: grant.owner, profile: grant.profile }),
      authenticatedAt: now,
    });
    const url = new URL(pending.redirectUri);
    url.searchParams.set("code", code);
    if (pending.state !== null) url.searchParams.set("state", pending.state);
    if (this.nativeIssuer()) url.searchParams.set("iss", this.issuer);
    return url.toString();
  }

  /**
   * Record a failed login; `true` when the sign-in is now dropped. Only TOTP
   * failures count towards the TOTP limits, and only they go to the security
   * journal (they are bounded by those limits); a failed passkey is noise.
   */
  private loginFailed(pending: PendingAuthorization, method: string): boolean {
    if (method === "totp") this.store.recordTotpFailure();
    let failures = this.signInFailures.get(pending.nonce);
    if (failures === undefined) {
      if (this.signInFailures.size >= MAX_TRACKED_FAILED_SIGN_INS) this.signInFailures.delete(this.signInFailures.keys().next().value as string);
      failures = { count: 0, expiresAt: pending.createdAt + AUTHORIZATION_TTL_MS };
      this.signInFailures.set(pending.nonce, failures);
    }
    failures.count += 1;
    this.journal({ event: "login", method, client: pending.clientId, outcome: "fail", noise: method !== "totp" });
    return failures.count >= MAX_FAILURES_PER_AUTHORIZATION;
  }

  /** End the TOTP failure streak after a successful login; a broken record must not undo the login. */
  private endTotpStreak(): void {
    try {
      this.store.clearTotpFailures();
    } catch (error) {
      this.onError(`clearing the TOTP failures: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async loginTotp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = await this.readForm(req, res);
    if (form === undefined) return;
    const txn = form.get("txn") ?? "";
    const pending = this.takePending(txn);
    if (pending === undefined) {
      this.journal({ event: "login", method: "totp", client: null, outcome: "fail", noise: true });
      this.errorPage(res, 400, "This sign-in has expired; start again from your client.");
      return;
    }
    if (pending === "other-realm") {
      this.journal({ event: "login", method: "totp", client: null, outcome: "other-realm", noise: true });
      this.errorPage(res, 400, OTHER_REALM_MESSAGE);
      return;
    }
    const policy = this.store.policy();
    const owner = this.ownerOf(this.store.totpOwner(), policy);
    if (!this.admitsCredential(this.store.totpOwner(), policy)) {
      // Refused before the code is checked: it is neither spent nor counted as a guess.
      this.journal({ event: "login", method: "totp", client: pending.clientId, outcome: "not-admitted", owner, noise: true });
      this.errorPage(res, 403, "Sign-in with a code is not available at this address.");
      return;
    }
    const limit = this.store.totpLimit();
    if (limit !== "ok") {
      this.journal({ event: "login", method: "totp", client: pending.clientId, outcome: limit === "locked" ? "locked" : "limited", noise: true });
      this.errorPage(
        res,
        429,
        limit === "locked"
          ? "TOTP is locked after too many failed codes; sign in with a passkey or run exocortex mcp-auth totp-unlock."
          : "Too many failed sign-ins; try again later.",
      );
      return;
    }
    if (this.store.checkTotp(form.get("code") ?? "")) {
      this.endTotpStreak();
      this.journal({ event: "login", method: "totp", client: pending.clientId, outcome: "ok", owner });
      const location = this.issueCode(pending, this.grantFor(owner, policy));
      if (location === null) {
        this.errorPage(res, 400, "Native read authorization refused.");
        return;
      }
      if (pending.nativeRevision !== undefined) {
        // Preserve strict CSP/form-action 'self'. The browser receives only the
        // server-generated validated callback; no arbitrary external target.
        this.sendPage(
          res,
          200,
          "Continue in Exocortex",
          `<h1>Continue in Exocortex</h1><p><a href="${htmlEscape(location)}">Open app</a></p>`,
          randomToken(16),
          `location.replace(${scriptJson(location)});`,
        );
        return;
      }
      res.writeHead(302, { Location: location, "Cache-Control": "no-store", "Content-Length": "0" });
      res.end();
      return;
    }
    if (this.loginFailed(pending, "totp")) {
      this.errorPage(res, 429, "Too many failed attempts; start again from your client.");
      return;
    }
    const client = this.store.getClient(pending.clientId);
    this.loginPage(
      res,
      401,
      txn,
      pending,
      pending.nativeRevision === undefined
        ? (client?.name ?? null)
        : "Native Exocortex read client",
      "Wrong or already used code.",
    );
  }

  async loginPasskey(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req, res);
    if (body === undefined) return;
    const input = body as { txn?: unknown; id?: unknown; clientDataJSON?: unknown; authenticatorData?: unknown; signature?: unknown };
    const txn = typeof input.txn === "string" ? input.txn : "";
    const pending = this.takePending(txn);
    if (pending === undefined) {
      this.journal({ event: "login", method: "passkey", client: null, outcome: "fail", noise: true });
      sendJson(res, 400, { error: "This sign-in has expired; start again from your client." });
      return;
    }
    if (pending === "other-realm") {
      this.journal({ event: "login", method: "passkey", client: null, outcome: "other-realm", noise: true });
      sendJson(res, 400, { error: OTHER_REALM_MESSAGE });
      return;
    }
    const policy = this.store.policy();
    // The global cut-off guards the guessable factor (TOTP) only: a passkey cannot be guessed,
    // and a flood of wrong TOTP codes must not lock the owner's Face ID login out.
    const passkey = this.store.listPasskeys().find((candidate) => candidate.id === input.id);
    let signCount: number | null = null;
    if (passkey !== undefined && typeof input.clientDataJSON === "string" && typeof input.authenticatorData === "string" && typeof input.signature === "string") {
      try {
        signCount = verifyAssertion(
          { clientDataJSON: input.clientDataJSON, authenticatorData: input.authenticatorData, signature: input.signature },
          passkey,
          { challenge: pending.challenge, origin: this.origin, rpId: this.rpId },
        );
      } catch {
        signCount = null;
      }
    }
    // The owner is the passkey's, and only the passkey's: one not admitted to this realm's profile gets no code.
    const owner = passkey === undefined ? undefined : this.ownerOf(passkey.owner, policy);
    if (passkey === undefined || signCount === null || !this.admitsCredential(passkey.owner, policy)) {
      const dropped = this.loginFailed(pending, "passkey");
      sendJson(res, dropped ? 429 : 401, { error: dropped ? "Too many failed attempts; start again from your client." : "The passkey was not accepted." });
      return;
    }
    this.store.updateSignCount(passkey.id, signCount);
    this.endTotpStreak();
    this.journal({
      event: "login",
      method: "passkey",
      client: pending.clientId,
      outcome: "ok",
      owner,
    });
    const location = this.issueCode(pending, this.grantFor(owner, policy));
    if (location === null) {
      sendJson(res, 400, { error: "Native read authorization refused." });
      return;
    }
    sendJson(res, 200, { redirect: location });
  }

  // ------------------------------------------------------------ token endpoint

  private tokenError(res: ServerResponse, status: number, error: string, description: string): void {
    sendJson(res, status, { error, error_description: description }, { Pragma: "no-cache" });
  }

  private findCode(code: string): CodeRecord | undefined {
    const hash = tokenHash(code);
    let found: CodeRecord | undefined;
    for (const [key, record] of this.codes) {
      if (constantTimeEqual(key, hash) && found === undefined) found = record;
    }
    return found;
  }

  async token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const contentType = req.headers["content-type"] ?? "";
    if (!/^application\/x-www-form-urlencoded\b/i.test(contentType)) {
      req.resume();
      this.tokenError(res, 400, "invalid_request", "the token endpoint takes application/x-www-form-urlencoded");
      return;
    }
    const body = await readSmallBody(req, MAX_FORM_BYTES);
    if (body === null) {
      res.once("finish", () => req.destroy());
      this.tokenError(res, 413, "invalid_request", "request too large");
      return;
    }
    const params = new URLSearchParams(body.toString("utf8"));
    for (const key of new Set(params.keys())) {
      if (params.getAll(key).length > 1) {
        this.tokenError(res, 400, "invalid_request", `parameter ${key} is repeated`);
        return;
      }
    }
    if (
      NativeReadRegistry.hasNativeClientNamespace(
        params.get("client_id") ?? "",
      ) ||
      NativeReadRegistry.hasNativeCodeNamespace(params.get("code") ?? "") ||
      NativeReadRegistry.hasNativeAccessNamespace(
        params.get("refresh_token") ?? "",
      )
    ) {
      this.exchangeNative(res, params);
      return;
    }
    const requested = params.get("resource") ?? undefined;
    const grantType = params.get("grant_type");
    if (grantType === "authorization_code") {
      this.exchangeCode(res, params, requested);
    } else if (grantType === "refresh_token") {
      this.refresh(res, params, requested);
    } else {
      this.tokenError(res, 400, "unsupported_grant_type", "only authorization_code and refresh_token are supported");
    }
  }

  private exchangeNative(res: ServerResponse, params: URLSearchParams): void {
    const client = this.currentNativeClient();
    const keys = [
      "grant_type",
      "client_id",
      "redirect_uri",
      "resource",
      "scope",
      "code_verifier",
      "code",
    ];
    if (
      !client ||
      params.get("grant_type") !== "authorization_code" ||
      [...params.keys()].length !== keys.length ||
      !keys.every((key) => params.getAll(key).length === 1)
    ) {
      this.tokenError(res, 400, "invalid_grant", "native read grant refused");
      return;
    }
    const redemption = this.nativeRead!.redeem({
      code: params.get("code")!,
      verifier: params.get("code_verifier")!,
      clientId: params.get("client_id")!,
      redirectUri: params.get("redirect_uri")!,
      resource: params.get("resource")!,
      scope: params.get("scope")!,
    });
    const result = redemption.response;
    const current = result
      ? this.nativeRead!.verify(result.access_token, this.profile, this.issuer)
      : null;
    if (!result || !current) {
      this.journal({
        event: "token",
        method: "authorization_code",
        client: client.clientId,
        outcome: redemption.outcome === "reuse" ? "reuse" : "fail",
        noise: redemption.outcome === "noise",
      });
      this.tokenError(res, 400, "invalid_grant", "native read grant refused");
      return;
    }
    this.journal({
      event: "token",
      method: "authorization_code",
      client: client.clientId,
      outcome: "ok",
      owner: current.owner ?? undefined,
    });
    sendJson(res, 200, result, { Pragma: "no-cache" });
  }
  private sendTokens(res: ServerResponse, tokens: { accessToken: string; refreshToken: string; expiresIn: number }): void {
    sendJson(
      res,
      200,
      { access_token: tokens.accessToken, token_type: "Bearer", expires_in: tokens.expiresIn, refresh_token: tokens.refreshToken },
      { Pragma: "no-cache" },
    );
  }

  private exchangeCode(res: ServerResponse, params: URLSearchParams, requested: string | undefined): void {
    const code = params.get("code") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    const clientId = params.get("client_id") ?? "";
    const verifier = params.get("code_verifier") ?? "";
    if (code === "" || redirectUri === "" || clientId === "" || verifier === "") {
      this.journal({ event: "token", method: "authorization_code", client: clientId === "" ? null : clientId, outcome: "fail", noise: true });
      this.tokenError(res, 400, "invalid_request", "code, redirect_uri, client_id and code_verifier are required");
      return;
    }
    const record = this.findCode(code);
    const fail = (reason: string, outcome = "fail"): void => {
      // An unknown code is anyone's noise; a failure on a real code is a security event.
      this.journal({ event: "token", method: "authorization_code", client: record?.clientId ?? null, outcome, noise: record === undefined });
      this.tokenError(res, 400, "invalid_grant", reason);
    };
    if (record === undefined) {
      fail("unknown authorization code");
      return;
    }
    if (record.used) {
      // A code presented twice: whatever it bought is revoked. The security
      // journal gets one line per code; later presentations are noise.
      if (record.family !== null) this.store.revokeFamily(record.family);
      if (record.reuseReported) {
        this.journal({ event: "token", method: "authorization_code", client: record.clientId, outcome: "reuse", noise: true });
        this.tokenError(res, 400, "invalid_grant", "authorization code already used");
        return;
      }
      record.reuseReported = true;
      fail("authorization code already used", "reuse");
      return;
    }
    record.used = true;
    if (record.expiresAt <= this.now()) {
      fail("authorization code expired");
      return;
    }
    if (record.issuedAt <= this.store.revokedBefore()) {
      fail("authorization code revoked");
      return;
    }
    if (record.clientId !== clientId) {
      fail("authorization code was issued to another client");
      return;
    }
    if (record.redirectUri !== redirectUri) {
      fail("redirect_uri does not match the authorization request");
      return;
    }
    if (!isPkceVerifier(verifier) || !constantTimeEqual(pkceChallenge(verifier), record.codeChallenge)) {
      fail("code_verifier does not match the code challenge");
      return;
    }
    if (record.resource !== this.resource) {
      fail("authorization code was issued at another address");
      return;
    }
    if (requested !== undefined && requested !== this.resource) {
      this.journal({ event: "token", method: "authorization_code", client: record.clientId, outcome: "fail" });
      this.tokenError(res, 400, "invalid_target", "the resource is not served here");
      return;
    }
    const grant = record.owner === undefined || record.profile === undefined ? undefined : { owner: record.owner, profile: record.profile, authenticatedAt: record.authenticatedAt };
    const tokens = this.store.issueTokens(record.clientId, this.resource, grant);
    record.family = tokens.family;
    this.journal({ event: "token", method: "authorization_code", client: record.clientId, outcome: "ok", owner: record.owner });
    this.sendTokens(res, tokens);
  }

  private refresh(res: ServerResponse, params: URLSearchParams, requested: string | undefined): void {
    const token = params.get("refresh_token") ?? "";
    const clientId = params.get("client_id") ?? "";
    if (token === "" || clientId === "") {
      this.journal({ event: "refresh", method: "refresh_token", client: clientId === "" ? null : clientId, outcome: "fail", noise: true });
      this.tokenError(res, 400, "invalid_request", "refresh_token and client_id are required");
      return;
    }
    const outcome = this.store.refresh(token, clientId, this.resource, requested, this.profile);
    if (!outcome.ok) {
      // A reuse revokes the family, so it is journaled once and never counted
      // here; any other failure on a known family goes to the security journal
      // the first time per kind (error, and whether the family's own client
      // presented it), so the owner's harmless failure cannot hide a stranger's.
      const presenter = outcome.client === clientId ? "own" : "other";
      const noise = outcome.family === null || (!outcome.reused && !this.firstFailure(`${outcome.family}:${outcome.error}:${presenter}`));
      this.journal({ event: "refresh", method: "refresh_token", client: outcome.client, outcome: outcome.reused ? "reuse" : "fail", noise, owner: outcome.owner });
      this.tokenError(res, 400, outcome.error, outcome.reused ? "refresh token already used; the session is revoked" : "invalid refresh token");
      return;
    }
    // A repeat inside the replay window is not a theft, but it is a credential
    // event of its own: the security journal names it, so a run of them is visible.
    this.journal({ event: "refresh", method: "refresh_token", client: outcome.client, outcome: outcome.replay ? "replay" : "ok", owner: outcome.owner });
    this.sendTokens(res, outcome.tokens);
  }

  // ------------------------------------------------------------ passkey enrolment

  enrolPage(req: IncomingMessage, res: ServerResponse): void {
    req.resume();
    const body =
      `<h1>Add a passkey</h1><p class="muted">This one-time page comes from <code>exocortex mcp-auth passkey-link</code>.</p>` +
      `<button id="enrol" type="button">Create a passkey</button><p id="msg"></p>`;
    this.sendPage(res, 200, "Add a passkey", body, randomToken(16), `const cfg=${scriptJson({ base: this.basePath })};` + PASSKEY_ENROL_SCRIPT);
  }

  /** The enrolment link a body names (its hash and owner, read once); `null` when invalid, used or expired. */
  private enrolToken(body: unknown): { hash: string; owner: string | undefined } | null {
    const token = (body as { t?: unknown }).t;
    if (typeof token !== "string" || token === "") return null;
    return this.store.checkEnrolment(token);
  }

  async enrolOptions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req, res);
    if (body === undefined) return;
    this.prune();
    // A wrong link token is not a TOTP guess: it never counts towards the TOTP limits (the token is 256-bit).
    const hash = this.enrolToken(body)?.hash ?? null;
    if (hash === null) {
      this.journal({ event: "enrol", method: "passkey", client: null, outcome: "fail", noise: true });
      sendJson(res, 403, { error: "This enrolment link is invalid, used or expired." });
      return;
    }
    const challenge = randomToken(32);
    this.enrolChallenges.set(hash, { challenge, expiresAt: this.now() + AUTHORIZATION_TTL_MS });
    sendJson(res, 200, {
      challenge,
      rp: { id: this.rpId, name: "Exocortex" },
      user: { id: base64url(randomBytes(16)), name: "exocortex", displayName: "Exocortex owner" },
    });
  }

  async enrol(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req, res);
    if (body === undefined) return;
    this.prune();
    const link = this.enrolToken(body);
    const hash = link === null ? null : link.hash;
    const issued = hash === null ? undefined : this.enrolChallenges.get(hash);
    const input = body as { clientDataJSON?: unknown; attestationObject?: unknown };
    let passkey = null;
    if (hash !== null && issued !== undefined && typeof input.clientDataJSON === "string" && typeof input.attestationObject === "string") {
      try {
        passkey = verifyRegistration(
          { clientDataJSON: input.clientDataJSON, attestationObject: input.attestationObject },
          { challenge: issued.challenge, origin: this.origin, rpId: this.rpId },
        );
      } catch {
        passkey = null;
      }
    }
    if (hash === null || passkey === null) {
      this.journal({ event: "enrol", method: "passkey", client: null, outcome: "fail", noise: true });
      sendJson(res, hash === null ? 403 : 400, { error: "The passkey was not enrolled." });
      return;
    }
    // A credential id already enrolled for another owner is refused: replacing it would take that owner's passkey away.
    const policy = this.store.policy();
    const taken = this.store.listPasskeys().find((existing) => existing.id === passkey.id);
    if (taken !== undefined && this.ownerOf(taken.owner, policy) !== this.ownerOf(link?.owner, policy)) {
      // In the security journal, not the noise one: only a holder of a valid link gets this far.
      this.journal({ event: "enrol", method: "passkey", client: null, outcome: "taken" });
      sendJson(res, 400, { error: "This passkey is already enrolled for another owner." });
      return;
    }
    this.store.addPasskey(passkey, link?.owner);
    this.store.consumeEnrolment(hash);
    this.enrolChallenges.delete(hash);
    this.journal({ event: "enrol", method: "passkey", client: null, outcome: "ok" });
    sendJson(res, 200, { ok: true });
  }

  // ------------------------------------------------------------ bodies

  private async readJson(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    const body = await readSmallBody(req, MAX_FORM_BYTES);
    if (body === null) {
      res.once("finish", () => req.destroy());
      sendJson(res, 413, { error: "invalid_request", error_description: "request too large" }, { Connection: "close" });
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(body.toString("utf8"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // Answered below.
    }
    sendJson(res, 400, { error: "invalid_request", error_description: "a JSON object is expected" });
    return undefined;
  }

  private async readForm(req: IncomingMessage, res: ServerResponse): Promise<URLSearchParams | undefined> {
    const body = await readSmallBody(req, MAX_FORM_BYTES);
    if (body === null) {
      res.once("finish", () => req.destroy());
      this.errorPage(res, 413, "Request too large.");
      return undefined;
    }
    return new URLSearchParams(body.toString("utf8"));
  }
}

interface Route {
  methods: string[];
  /** Served at the legacy address only (passkey enrolment). */
  legacyOnly?: boolean;
  /** Served only in this layout of the public URL; both when absent. */
  layout?: "origin" | "path";
  serve: (server: OAuthServer, req: IncomingMessage, res: ServerResponse, query: string) => Promise<void> | void;
}

const ROUTES: Record<string, Route> = {
  "/.well-known/oauth-protected-resource": {
    methods: ["GET"],
    serve: (server, req, res) => {
      req.resume();
      sendJson(res, 200, server.protectedResourceMetadata());
    },
  },
  "/.well-known/oauth-protected-resource/mcp": {
    methods: ["GET"],
    layout: "origin",
    serve: (server, req, res) => {
      req.resume();
      sendJson(res, 200, server.protectedResourceMetadata());
    },
  },
  "/.well-known/oauth-authorization-server": {
    methods: ["GET"],
    serve: (server, req, res) => {
      req.resume();
      sendJson(res, 200, server.authorizationServerMetadata());
    },
  },
  "/.well-known/openid-configuration": {
    methods: ["GET"],
    layout: "path",
    serve: (server, req, res) => {
      req.resume();
      sendJson(res, 200, server.openIdConfiguration());
    },
  },
  "/.well-known/jwks.json": {
    methods: ["GET"],
    layout: "path",
    serve: (_server, req, res) => {
      req.resume();
      sendJson(res, 200, { keys: [] });
    },
  },
  "/register": { methods: ["POST"], serve: (server, req, res) => server.register(req, res) },
  "/authorize": { methods: ["GET"], serve: (server, req, res, query) => server.authorize(req, res, query) },
  "/authorize/totp": { methods: ["POST"], serve: (server, req, res) => server.loginTotp(req, res) },
  "/authorize/passkey": { methods: ["POST"], serve: (server, req, res) => server.loginPasskey(req, res) },
  "/token": { methods: ["POST"], serve: (server, req, res) => server.token(req, res) },
  "/enrol": {
    methods: ["GET", "POST"],
    legacyOnly: true,
    serve: (server, req, res) => (req.method === "GET" ? server.enrolPage(req, res) : server.enrol(req, res)),
  },
  "/enrol/options": { methods: ["POST"], legacyOnly: true, serve: (server, req, res) => server.enrolOptions(req, res) },
};

/** An MCP handler: answers one request of the MCP endpoint. */
export type McpRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/**
 * Route a request of the HTTP mode: the MCP endpoint of a realm (`/mcp`, or `/`
 * under a public URL with a path; `/p/<profile>/mcp` for a profile) to its MCP
 * handler behind the bearer check, the OAuth endpoints to the realm, anything
 * else to 404. `mcpHandler` serves the legacy profile — at the legacy address
 * and at the legacy profile's path; any other profile gets its handler from
 * `profileHandler`, and answers 503 `profile_not_served` after the token check
 * when there is none (req bea88451).
 */
export interface AuthorizedRealmHandler {
  realm: string;
  handle(
    req: IncomingMessage,
    res: ServerResponse,
    grant: AccessGrant,
    current: () => boolean,
  ): Promise<void>;
}

export function createOAuthRouter(
  mcpHandler: McpRequestHandler,
  oauth: OAuthServer,
  profileHandler: (profile: string) => McpRequestHandler | undefined = () => undefined,
  authorized?: AuthorizedRealmHandler,
  nativeRead?: NativeReadRegistry,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  oauth.bindNativeRead(nativeRead, authorized?.realm);
  return async (req, res) => {
    const raw = req.url ?? "";
    const queryAt = raw.indexOf("?");
    const path = queryAt === -1 ? raw : raw.slice(0, queryAt);
    const query = queryAt === -1 ? "" : raw.slice(queryAt + 1);
    // The socket answers `Expect: 100-continue` here, after the bearer check, never before it.
    const wantsContinue = String(req.headers.expect ?? "").toLowerCase() === "100-continue";
    const located = oauth.locate(path);
    if (located.kind === "none") {
      req.resume();
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    const realm = located.server;
    if (located.kind === "broken") {
      // The policy cannot be read: no token is accepted (the bearer check reads it too) and no OAuth endpoint answers.
      if (located.path === realm.mcpPath && !realm.checkBearer(req, res)) return;
      req.resume();
      sendJson(res, 500, { error: "server_error", error_description: "internal error" });
      return;
    }
    if (located.path === realm.mcpPath) {
      // A configured protected realm never falls back to the old unfiltered
      // handler, even if its policy or source becomes unavailable.
      if (authorized !== undefined && realm.profile === authorized.realm) {
        const grant = realm.authenticateBearer(req, res, true);
        if (grant === null) return;
        if (
          realm.legacyProfile ||
          grant.owner === null ||
          grant.profile !== authorized.realm
        ) {
          req.resume();
          sendJson(res, 403, { error: "authorized_read_unavailable" });
          return;
        }
        if (wantsContinue) res.writeContinue();
        await authorized.handle(req, res, grant, () => {
          const current = realm.currentGrant(req, true);
          return (
            current !== null &&
            current.owner === grant.owner &&
            current.client === grant.client &&
            current.profile === grant.profile
          );
        });
        return;
      }
      if (authorized !== undefined) {
        const grant = realm.authenticateBearer(req, res);
        if (grant === null) return;
        if (grant.profile === authorized.realm) {
          req.resume();
          sendJson(res, 403, { error: "authorized_read_unavailable" });
          return;
        }
      } else if (!realm.checkBearer(req, res)) return;
      const handler = realm.legacyProfile ? mcpHandler : profileHandler(realm.profile ?? "");
      if (handler === undefined) {
        req.resume();
        sendJson(res, 503, { error: "profile_not_served", error_description: "this profile is not served yet" });
        return;
      }
      if (wantsContinue) res.writeContinue();
      await handler(req, res);
      return;
    }
    if (await realm.handle(located.path, query, req, res)) return;
    req.resume();
    sendJson(res, 404, { error: "not_found" });
  };
}

/** Browser side of the passkey login: get an assertion and post it. */
const PASSKEY_LOGIN_SCRIPT = `
const b64u=(b)=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const unb64u=(s)=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((s.length+3)%4)),(c)=>c.charCodeAt(0));
const msg=(t)=>{document.getElementById('msg').textContent=t;};
document.getElementById('passkey').addEventListener('click',async()=>{
  try{
    const cred=await navigator.credentials.get({publicKey:{challenge:unb64u(cfg.challenge),rpId:cfg.rpId,userVerification:'required',timeout:120000}});
    const r=await fetch(cfg.base+'/authorize/passkey',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({txn:cfg.txn,id:cred.id,
      clientDataJSON:b64u(cred.response.clientDataJSON),authenticatorData:b64u(cred.response.authenticatorData),signature:b64u(cred.response.signature)})});
    const out=await r.json();
    if(out.redirect){location.href=out.redirect;}else{msg(out.error||'The passkey was not accepted.');}
  }catch(e){msg(String(e));}
});`;

/** Browser side of the passkey enrolment: the one-time token rides in the URL fragment, never in a request line. */
const PASSKEY_ENROL_SCRIPT = `
const b64u=(b)=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const unb64u=(s)=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((s.length+3)%4)),(c)=>c.charCodeAt(0));
const msg=(t)=>{document.getElementById('msg').textContent=t;};
const t=new URLSearchParams(location.hash.slice(1)).get('t')||'';
const post=(p,b)=>fetch(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)}).then((r)=>r.json().then((j)=>({ok:r.ok,j})));
document.getElementById('enrol').addEventListener('click',async()=>{
  try{
    const o=await post(cfg.base+'/enrol/options',{t});
    if(!o.ok){msg(o.j.error);return;}
    const cred=await navigator.credentials.create({publicKey:{challenge:unb64u(o.j.challenge),rp:o.j.rp,
      user:{id:unb64u(o.j.user.id),name:o.j.user.name,displayName:o.j.user.displayName},
      pubKeyCredParams:[{type:'public-key',alg:-7}],authenticatorSelection:{userVerification:'required',residentKey:'required',requireResidentKey:true},
      attestation:'none',timeout:120000}});
    const r=await post(cfg.base+'/enrol',{t,clientDataJSON:b64u(cred.response.clientDataJSON),attestationObject:b64u(cred.response.attestationObject)});
    msg(r.ok?'Passkey added. You can close this page.':r.j.error);
  }catch(e){msg(String(e));}
});`;
