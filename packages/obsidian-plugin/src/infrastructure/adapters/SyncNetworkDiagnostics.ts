import { GITHUB_HOST, platformApiBase, promiseWithDeadline, redactTokens } from "@kitelev/exocortex-core";

/**
 * «Diagnose sync network (fetch)» — req 8b57d8f5 (ems__Bug a9b9e465).
 *
 * The sync transport of the plugin rides Obsidian `requestUrl`, which follows a
 * redirect to another origin by itself and carries `Authorization` there
 * (measured on desktop: a 302 from 127.0.0.1 to localhost delivered the header
 * to the second host). The chosen remedy is `fetch` with `redirect: "manual"`:
 * a redirect comes back as an `opaqueredirect` answer and the second host gets
 * no request at all (measured on Obsidian desktop 1.15.1 / Electron 33). Mobile
 * (WebKit under Capacitor) was not measured — this module runs the same steps on
 * the device and reports each outcome, so the transport can be switched only
 * after a green report from a phone.
 *
 * Read-only by construction: GET, a conditional GET, HEAD, `POST /markdown`
 * (renders text, stores nothing) and one GET of a public archive that answers
 * 302. Nothing here touches the sync transport, the vault or a repository.
 *
 * Token boundary: the steps that carry `Authorization` address only
 * `apiBase` + a fixed path, and with `redirect: "manual"` a server-given
 * address is never requested; the redirect step carries no credentials at all. The token value never reaches the
 * report: every detail text is masked by value and by token family.
 */

/** Outcome of one step. */
export type DiagnosticOutcome = "ok" | "fail" | "skipped";

export interface DiagnosticStep {
  /** Stable step id (`get`, `conditional-get`, `head`, `post`, `redirect`). */
  id: string;
  /** Human-readable step title. */
  title: string;
  outcome: DiagnosticOutcome;
  /** HTTP status of the answer; `null` when no answer arrived. */
  status: number | null;
  /** `Response.type` (`cors`, `basic`, `opaqueredirect`, …); `null` without an answer. */
  responseType: string | null;
  /** Wall time of the step in milliseconds (0 for a skipped step). */
  ms: number;
  /** What was observed, or why it failed / was skipped. Token-masked. */
  detail: string;
}

export interface NetworkDiagnosticsReport {
  platform: "desktop" | "mobile";
  /** The bound host the authenticated steps talk to. */
  host: string;
  /** True when a token was sent to the bound host. */
  authenticated: boolean;
  steps: DiagnosticStep[];
}

/** The slice of the WHATWG `fetch` the diagnostics use. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface NetworkDiagnosticsOptions {
  fetch: FetchLike;
  /** `https://api.github.com` or `https://<host>/api/v4` of the bound host. */
  apiBase: string;
  /** Platform of the bound host. */
  sourcePlatform: "github" | "gitlab";
  /** Host name shown in the report. */
  host: string;
  /** The stored secret of the bound platform; `null`/empty ⇒ anonymous steps. */
  token: string | null;
  /** Path (from the API base) the read steps use, e.g. `/repos/o/r/git/ref/heads/main`. */
  readPath: string;
  /** Absolute URL that answers a redirect to another origin (no credentials are sent). */
  redirectProbeUrl: string;
  isMobile: boolean;
  /** Deadline per step (ms). Defaults to {@link DIAGNOSTIC_STEP_TIMEOUT_MS}. */
  stepTimeoutMs?: number;
  /** Clock (ms); defaults to `Date.now`. */
  now?: () => number;
}

export const DIAGNOSTIC_STEP_TIMEOUT_MS = 20_000;

/**
 * Public archive used by the redirect step: the GitHub API answers it 302 to
 * the archive host, another origin. GitHub regardless of the binding — gitlab.com
 * has no stable public cross-origin 302 (req 8b57d8f5, known limits).
 */
export const DEFAULT_REDIRECT_PROBE_URL = `${platformApiBase("github", GITHUB_HOST)}/repos/kitelev/exocortex/tarball/HEAD`;

const DETAIL_LIMIT = 300;

function errMsg(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** A redirect answer that was NOT followed: `opaqueredirect` (browsers) or a raw 3xx (Node). */
export function isUnfollowedRedirect(resp: Pick<Response, "type" | "status">): boolean {
  return resp.type === "opaqueredirect" || (resp.status >= 300 && resp.status < 400);
}

/**
 * Run the read-only `fetch` diagnostics and return the report. Never throws:
 * a step that fails is reported as `fail` and the remaining steps still run.
 */
export async function runSyncNetworkDiagnostics(
  opts: NetworkDiagnosticsOptions,
): Promise<NetworkDiagnosticsReport> {
  const token = typeof opts.token === "string" && opts.token.length > 0 ? opts.token : null;
  const redact = (m: string): string => redactTokens(m, token ?? "");
  const now = opts.now ?? (() => Date.now());
  const timeoutMs = Math.max(1, opts.stepTimeoutMs ?? DIAGNOSTIC_STEP_TIMEOUT_MS);
  const apiBase = opts.apiBase.replace(/\/+$/, "");
  const accept =
    opts.sourcePlatform === "github" ? "application/vnd.github+json" : "application/json";

  const apiHeaders = (extra: Record<string, string> = {}): Record<string, string> => {
    const headers: Record<string, string> = { Accept: accept, ...extra };
    if (opts.sourcePlatform === "github") headers["X-GitHub-Api-Version"] = "2022-11-28";
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    return headers;
  };

  /** The authenticated steps: every URL is `apiBase` + a fixed path, never a server-given address. */
  const apiFetch = (url: string, init: RequestInit): Promise<Response> =>
    opts.fetch(url, { ...init, redirect: "manual", cache: "no-store" });

  const steps: DiagnosticStep[] = [];
  const step = async (
    id: string,
    title: string,
    run: () => Promise<Omit<DiagnosticStep, "id" | "title" | "ms">>,
  ): Promise<void> => {
    const start = now();
    try {
      const r = await promiseWithDeadline(
        run(),
        timeoutMs,
        () => new Error(`no answer within ${timeoutMs} ms`),
      );
      steps.push({ id, title, ...r, detail: redact(truncate(r.detail, DETAIL_LIMIT)), ms: now() - start });
    } catch (err) {
      steps.push({
        id,
        title,
        outcome: "fail",
        status: null,
        responseType: null,
        ms: now() - start,
        detail: redact(truncate(errMsg(err), DETAIL_LIMIT)),
      });
    }
  };

  const readUrl = `${apiBase}${opts.readPath.startsWith("/") ? "" : "/"}${opts.readPath}`;
  // Holder: an assignment inside the step callback is invisible to TS narrowing.
  const seen: { etag: string | null } = { etag: null };

  // (а) GET — the answer is readable and carries ETag.
  await step("get", "GET (read)", async () => {
    const resp = await apiFetch(readUrl, { method: "GET", headers: apiHeaders() });
    const text = await resp.text();
    seen.etag = resp.headers.get("etag");
    const rate =
      resp.headers.get("x-ratelimit-remaining") !== null ? "rate limit readable" : "no rate-limit header";
    if (isUnfollowedRedirect(resp)) {
      return { outcome: "fail", status: resp.status, responseType: resp.type, detail: "the API answered a redirect" };
    }
    return {
      outcome: resp.ok ? "ok" : "fail",
      status: resp.status,
      responseType: resp.type,
      detail: resp.ok
        ? `${text.length} chars read, ETag ${seen.etag !== null ? "present" : "absent"}, ${rate}`
        : `HTTP ${resp.status}: ${text}`,
    };
  });

  // (б) conditional GET — 304 expected; skipped without an ETag from (а).
  if (seen.etag === null) {
    steps.push({
      id: "conditional-get",
      title: "Conditional GET (If-None-Match)",
      outcome: "skipped",
      status: null,
      responseType: null,
      ms: 0,
      detail: "the GET step gave no ETag — no request sent",
    });
  } else {
    const tag: string = seen.etag;
    await step("conditional-get", "Conditional GET (If-None-Match)", async () => {
      const resp = await apiFetch(readUrl, { method: "GET", headers: apiHeaders({ "If-None-Match": tag }) });
      return {
        outcome: resp.status === 304 ? "ok" : "fail",
        status: resp.status,
        responseType: resp.type,
        detail: resp.status === 304 ? "304 Not Modified" : `expected 304, got HTTP ${resp.status}`,
      };
    });
  }

  // (в) HEAD.
  await step("head", "HEAD", async () => {
    const resp = await apiFetch(readUrl, { method: "HEAD", headers: apiHeaders() });
    return {
      outcome: resp.ok ? "ok" : "fail",
      status: resp.status,
      responseType: resp.type,
      detail: resp.ok ? "headers only" : `HTTP ${resp.status}`,
    };
  });

  // (г) POST with a JSON body, answer read as bytes. `/markdown` renders and stores nothing.
  await step("post", "POST (JSON body, bytes)", async () => {
    const resp = await apiFetch(`${apiBase}/markdown`, {
      method: "POST",
      headers: apiHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "Exocortex network diagnostics" }),
    });
    const bytes = new Uint8Array(await resp.arrayBuffer());
    return {
      outcome: resp.ok && bytes.byteLength > 0 ? "ok" : "fail",
      status: resp.status,
      responseType: resp.type,
      detail: resp.ok
        ? `${bytes.byteLength} bytes read`
        : `HTTP ${resp.status}: ${new TextDecoder().decode(bytes)}`,
    };
  });

  // (д) a redirect to another origin is NOT followed — no credentials on this request.
  await step("redirect", "Redirect is not followed", async () => {
    const resp = await opts.fetch(opts.redirectProbeUrl, {
      method: "GET",
      headers: { Accept: "application/vnd.github+json" },
      redirect: "manual",
      cache: "no-store",
      credentials: "omit",
    });
    const unfollowed = isUnfollowedRedirect(resp);
    return {
      outcome: unfollowed ? "ok" : "fail",
      status: resp.status,
      responseType: resp.type,
      detail: unfollowed
        ? "redirect returned unfollowed"
        : `the redirect was followed (HTTP ${resp.status}, type ${resp.type}${resp.url ? `, ${resp.url}` : ""})`,
    };
  });

  return {
    platform: opts.isMobile ? "mobile" : "desktop",
    host: opts.host,
    authenticated: token !== null,
    steps,
  };
}

const MARK: Record<DiagnosticOutcome, string> = { ok: "OK", fail: "FAIL", skipped: "SKIPPED" };

/** Plain-text lines of a report (modal body, log lines, clipboard). */
export function formatSyncNetworkDiagnostics(report: NetworkDiagnosticsReport): string[] {
  const ok = report.steps.filter((s) => s.outcome === "ok").length;
  const lines = [
    `Sync network diagnostics (fetch) — ${report.platform}, host ${report.host}, ${
      report.authenticated ? "with token" : "without token (anonymous)"
    }`,
  ];
  for (const s of report.steps) {
    const answer =
      s.status === null ? "no answer" : `HTTP ${s.status}, type ${s.responseType ?? "?"}`;
    lines.push(`${MARK[s.outcome]} ${s.title} — ${answer}, ${s.ms} ms — ${s.detail}`);
  }
  lines.push(`Result: ${ok}/${report.steps.length} ok`);
  return lines;
}
