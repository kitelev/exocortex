/**
 * req 8b57d8f5 (ems__Bug a9b9e465) — wiring of «Diagnose sync network (fetch)»:
 * the host and the token are the sync's own (the binding of the collected set,
 * the secret of THAT platform), the command is registered unconditionally and
 * the report reaches the log and the modal token-masked.
 */

import { SpaceSetRefusalError, type SyncRepoSpec } from "@kitelev/exocortex-core";

import { DEFAULT_REDIRECT_PROBE_URL } from "../../../src/infrastructure/adapters/SyncNetworkDiagnostics";
import {
  SYNC_NETWORK_DIAGNOSTICS_COMMAND_ID,
  SYNC_NETWORK_DIAGNOSTICS_COMMAND_NAME,
  SyncNetworkDiagnosticsCommand,
  diagnosticsTargetFor,
  registerSyncNetworkDiagnosticsCommand,
  type SyncNetworkDiagnosticsDeps,
} from "../../../src/infrastructure/adapters/SyncNetworkDiagnosticsCommand";
import type { SyncHostBinding } from "../../../src/infrastructure/adapters/SyncHostBinding";

const R = "@req:8b57d8f5-ad90-4caa-9198-465bc1244564";
const GH: SyncHostBinding = { host: "github.com", platform: "github", expectedHostSource: "default" };
const GL: SyncHostBinding = { host: "gitlab.example.org", platform: "gitlab", expectedHostSource: "device" };
const SPEC: SyncRepoSpec = {
  owner: "kitelev",
  repo: "exoas-x",
  branch: "release/next",
  repoKey: "kitelev/exoas-x#release/next",
  localPath: "assetspaces/kitelev/exoas-x",
};
const TOKEN = "ghp_commandProbeToken0123456789abcdefgh";

function fakeResponse(status: number, type: string, body = "{}", headers: Record<string, string> = {}): Response {
  const buf = Buffer.from(body, "utf-8");
  const bytes = new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  return {
    status,
    type,
    ok: status >= 200 && status < 300,
    url: "",
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    text: () => Promise.resolve(body),
    arrayBuffer: () => Promise.resolve(bytes.buffer),
  } as unknown as Response;
}

function deps(over: Partial<SyncNetworkDiagnosticsDeps> = {}): {
  deps: SyncNetworkDiagnosticsDeps;
  calls: { url: string; init: RequestInit }[];
  logs: string[];
  notices: string[];
  reports: string[][];
  secretKeys: string[];
} {
  const calls: { url: string; init: RequestInit }[] = [];
  const logs: string[] = [];
  const notices: string[] = [];
  const reports: string[][] = [];
  const secretKeys: string[] = [];
  return {
    calls,
    logs,
    notices,
    reports,
    secretKeys,
    deps: {
      collectSpecs: () => Promise.resolve({ specs: [SPEC], binding: GH }),
      readSecret: (key) => {
        secretKeys.push(key);
        return Promise.resolve(TOKEN);
      },
      fetch: (url, init) => {
        calls.push({ url, init });
        if (url.includes("tarball")) return Promise.resolve(fakeResponse(0, "opaqueredirect"));
        return Promise.resolve(fakeResponse(401, "cors", `{"message":"bad ${TOKEN}"}`));
      },
      isMobile: true,
      notify: (m) => notices.push(m),
      log: (m) => logs.push(m),
      showReport: (lines) => reports.push(lines),
      ...over,
    },
  };
}

describe(`Diagnose sync network (fetch) — command ${R}`, () => {
  it(`C1 ${R} — github binding: the ref of the first sync unit, encoded segment by segment`, () => {
    expect(diagnosticsTargetFor({ specs: [SPEC], binding: GH })).toEqual({
      apiBase: "https://api.github.com",
      sourcePlatform: "github",
      host: "github.com",
      readPath: "/repos/kitelev/exoas-x/git/ref/heads/release/next",
    });
  });

  it(`C2 ${R} — github binding without sync units: a public repository`, () => {
    expect(diagnosticsTargetFor({ specs: [], binding: GH }).readPath).toBe("/repos/kitelev/exocortex");
  });

  it(`C3 ${R} — gitlab binding: the API base of the bound host and /version`, () => {
    expect(diagnosticsTargetFor({ specs: [], binding: GL })).toEqual({
      apiBase: "https://gitlab.example.org/api/v4",
      sourcePlatform: "gitlab",
      host: "gitlab.example.org",
      readPath: "/version",
    });
  });

  it(`C4 ${R} — the secret of the bound platform is read, and the token goes only to its API base`, async () => {
    const gh = deps();
    await new SyncNetworkDiagnosticsCommand(gh.deps).invoke();
    expect(gh.secretKeys).toEqual(["pat"]);
    const authed = gh.calls.filter((c) => (c.init.headers as Record<string, string>).Authorization !== undefined);
    expect(authed.length).toBeGreaterThan(0);
    expect(authed.every((c) => c.url.startsWith("https://api.github.com/"))).toBe(true);
    expect(gh.calls.filter((c) => c.url.includes("tarball")).every((c) => (c.init.headers as Record<string, string>).Authorization === undefined)).toBe(true);

    const gl = deps({ collectSpecs: () => Promise.resolve({ specs: [], binding: GL }) });
    await new SyncNetworkDiagnosticsCommand(gl.deps).invoke();
    expect(gl.secretKeys).toEqual(["gitlab-pat"]);
    const glAuthed = gl.calls.filter((c) => (c.init.headers as Record<string, string>).Authorization !== undefined);
    expect(glAuthed.length).toBeGreaterThan(0);
    expect(glAuthed.every((c) => c.url.startsWith("https://gitlab.example.org/api/v4/"))).toBe(true);
  });

  it(`C5 ${R} — the report goes to the log and the modal, token-masked`, async () => {
    const d = deps();
    const report = await new SyncNetworkDiagnosticsCommand(d.deps).invoke();
    expect(report?.platform).toBe("mobile");
    expect(d.reports).toHaveLength(1);
    expect(d.logs).toHaveLength(d.reports[0]?.length ?? -1);
    expect(d.logs.every((l) => l.startsWith("[ExoSync diagnostics] "))).toBe(true);
    const all = [...d.logs, ...(d.reports[0] ?? []), ...d.notices].join("\n");
    expect(all).toContain("bad");
    expect(all).not.toContain(TOKEN);
  });

  it(`C6 ${R} — a refused binding: a notice, no secret read, no request`, async () => {
    const d = deps({
      collectSpecs: () => Promise.reject(new SpaceSetRefusalError(["two hosts"])),
    });
    const report = await new SyncNetworkDiagnosticsCommand(d.deps).invoke();
    expect(report).toBeNull();
    expect(d.secretKeys).toEqual([]);
    expect(d.calls).toEqual([]);
    expect(d.notices.join("\n")).toContain("no host binding");
  });

  it(`C7 ${R} — registered with a stable id and the palette name`, () => {
    const added: { id: string; name: string; callback: () => void }[] = [];
    registerSyncNetworkDiagnosticsCommand(
      { addCommand: (c) => added.push(c) },
      new SyncNetworkDiagnosticsCommand(deps().deps),
    );
    expect(added.map((c) => [c.id, c.name])).toEqual([
      [SYNC_NETWORK_DIAGNOSTICS_COMMAND_ID, SYNC_NETWORK_DIAGNOSTICS_COMMAND_NAME],
    ]);
    expect(SYNC_NETWORK_DIAGNOSTICS_COMMAND_ID).toBe("exosync-diagnose-network");
    expect(SYNC_NETWORK_DIAGNOSTICS_COMMAND_NAME).toBe("Diagnose sync network (fetch)");
  });

  it(`C8 ${R} — a second invocation while running is refused, not doubled`, async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const d = deps({
      collectSpecs: async () => {
        await gate;
        return { specs: [SPEC], binding: GH };
      },
    });
    const cmd = new SyncNetworkDiagnosticsCommand(d.deps);
    const first = cmd.invoke();
    const second = await cmd.invoke();
    release();
    await first;
    expect(second).toBeNull();
    expect(d.notices).toContain("Sync network diagnostics are already running");
    expect(d.reports).toHaveLength(1);
  });

  it(`C9 ${R} — the redirect probe is the public archive on the GitHub API, requested without credentials`, async () => {
    expect(DEFAULT_REDIRECT_PROBE_URL).toBe("https://api.github.com/repos/kitelev/exocortex/tarball/HEAD");
    const d = deps();
    await new SyncNetworkDiagnosticsCommand(d.deps).invoke();
    const probe = d.calls.filter((c) => c.url === DEFAULT_REDIRECT_PROBE_URL);
    expect(probe).toHaveLength(1);
    expect((probe[0]?.init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(probe[0]?.init.credentials).toBe("omit");
    expect(probe[0]?.init.redirect).toBe("manual");
  });

  it(`C10 ${R} — after a run completes, the command runs again (the busy flag is released)`, async () => {
    const d = deps();
    const cmd = new SyncNetworkDiagnosticsCommand(d.deps);
    expect(await cmd.invoke()).not.toBeNull();
    expect(await cmd.invoke()).not.toBeNull();
    expect(d.reports).toHaveLength(2);
  });

  it(`C11 ${R} — owner and repo are encoded as path segments`, () => {
    const odd: SyncRepoSpec = { ...SPEC, owner: "o w", repo: "r#1", branch: "main" };
    expect(diagnosticsTargetFor({ specs: [odd], binding: GH }).readPath).toBe(
      "/repos/o%20w/r%231/git/ref/heads/main",
    );
  });

  it(`C12 ${R} — a refusal that repeats a credential URL is masked in the notice`, async () => {
    const leaked = `ghp_${"Z".repeat(36)}`;
    const d = deps({
      collectSpecs: () => Promise.reject(new SpaceSetRefusalError([`https://oauth2:${leaked}@host/x`])),
    });
    await new SyncNetworkDiagnosticsCommand(d.deps).invoke();
    expect(d.notices.join("\n")).toContain("no host binding");
    expect(d.notices.join("\n")).not.toContain(leaked);
  });

  it(`C13 ${R} — an unreadable secret: a notice, no request, no throw`, async () => {
    const leaked = `ghp_${"Y".repeat(36)}`;
    const d = deps({ readSecret: () => Promise.reject(new Error(`store unreadable near ${leaked}`)) });
    await expect(new SyncNetworkDiagnosticsCommand(d.deps).invoke()).resolves.toBeNull();
    expect(d.calls).toEqual([]);
    expect(d.notices.join("\n")).toContain("the stored token could not be read");
    expect(d.notices.join("\n")).not.toContain(leaked);
  });

  it(`C14 ${R} — a report that cannot be shown still returns, with a notice and the log lines`, async () => {
    const d = deps({
      showReport: () => {
        throw new Error("no modal");
      },
    });
    const report = await new SyncNetworkDiagnosticsCommand(d.deps).invoke();
    expect(report).not.toBeNull();
    expect(d.logs.length).toBeGreaterThan(0);
    expect(d.notices.join("\n")).toContain("the report could not be shown");
  });

  it(`C15 ${R} — a log sink that throws does not stop the report`, async () => {
    const d = deps({
      log: () => {
        throw new Error("log file unavailable");
      },
    });
    const report = await new SyncNetworkDiagnosticsCommand(d.deps).invoke();
    expect(report).not.toBeNull();
    expect(d.reports).toHaveLength(1);
  });
});
