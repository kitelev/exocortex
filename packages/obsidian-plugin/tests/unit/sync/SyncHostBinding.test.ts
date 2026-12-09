/**
 * @jest-environment node
 *
 * Reason: the GitLab archive is decompressed via Web Streams
 * (DecompressionStream), which jest-environment-jsdom does not expose.
 *
 * req de7e45bc (RFC abf58840 Ф5) п. 1-4, 6 — the plugin binds the sync set to
 * the device's expected host (the CLI rules of req bd51bdfc), reads exactly
 * the secret of the bound platform, and — on a GitLab binding — reaches the
 * project through the core GitLab provider over its `requestUrl` transport:
 * head, commit, tree pages, raw blobs, the blob id, the archive and the batch
 * commit, with no request leaving the GitLab host.
 */

jest.mock("obsidian", () => ({
  requestUrl: jest.fn(),
}));

import { TextDecoder, TextEncoder } from "node:util";
if (typeof globalThis.TextEncoder === "undefined") {
  globalThis.TextEncoder = TextEncoder as typeof globalThis.TextEncoder;
}
if (typeof globalThis.TextDecoder === "undefined") {
  globalThis.TextDecoder = TextDecoder as unknown as typeof globalThis.TextDecoder;
}

import { requestUrl } from "obsidian";
import type { App } from "obsidian";
import { SpaceSetRefusalError, type RemoteRepository, type SpaceHost, type SyncRepoSpec } from "@kitelev/exocortex-core";
import { FakeGitLabRepo } from "../../../../core/tests/unit/services/sync/fakeGitLab";
import {
  GITHUB_DEFAULT_BINDING,
  GITLAB_PAT_SECRET_KEY,
  bindSyncHost,
  readExpectedHostText,
  secretKeyFor,
  writeExpectedHost,
  syncRemoteFor,
  tokenNameFor,
} from "../../../src/infrastructure/adapters/SyncHostBinding";
import { InMemoryAdapter, makeApp } from "./syncTestHelpers";
import { fakeGitLabRequestUrl, isGitHubHost, type RecordedRequest } from "./gitLabRequestUrlStand";

const requestUrlMock = requestUrl as unknown as jest.Mock;
const R = "@req:de7e45bc-12bf-40db-83b5-a47e429fa782";
const GL = "gitlab.stand.test";
const GITHUB_PAT = `ghp_${"G".repeat(36)}`;
const GITLAB_TOKEN = "glpat-stand-token";

const gitlabHost = (n = 1): SpaceHost => ({ host: GL, platform: "gitlab", declarations: n });
const githubHost = (n = 1): SpaceHost => ({ host: "github.com", platform: "github", declarations: n });

function appWithSecrets(secrets: Record<string, string>): App {
  const adapter = new InMemoryAdapter();
  adapter.mkdirAll(".obsidian/plugins/exocortex");
  adapter.files.set(".obsidian/plugins/exocortex/data.local.json", JSON.stringify(secrets));
  return makeApp({ adapter }) as unknown as App;
}

const spec = (): SyncRepoSpec => ({
  owner: "group",
  repo: "repo",
  branch: "main",
  repoKey: "group/repo#main",
  localPath: "assetspaces/group/repo",
  host: GL,
});

beforeEach(() => {
  requestUrlMock.mockReset();
});

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error("expected a value");
  return v;
}

function providerOf(remote: Awaited<ReturnType<typeof syncRemoteFor>>): RemoteRepository {
  return must(remote.remoteFor)(spec(), remote.transport);
}

describe("bindSyncHost — the CLI rules on the plugin (req de7e45bc п. 1)", () => {
  it(`B1 ${R} a GitHub set without a device pin binds to github.com, as before`, () => {
    expect(bindSyncHost([githubHost()], null)).toEqual(GITHUB_DEFAULT_BINDING);
  });

  it(`B2 ${R} a GitLab set without a device pin is refused (the device expects github.com)`, () => {
    let err: unknown;
    try {
      bindSyncHost([gitlabHost()], null);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SpaceSetRefusalError);
    expect((err as Error).message).toContain(
      `ExoSync refused before the first request: the declared sync units point at ${GL}, but this device expects github.com (default — no .exocortex/exosync-host)`,
    );
  });

  it(`B3 ${R} a GitLab set with the pin on its host binds to GitLab`, () => {
    expect(bindSyncHost([gitlabHost(2)], `${GL}\n`)).toEqual({ host: GL, platform: "gitlab", expectedHostSource: "device" });
  });

  it(`B4 ${R} a pin naming another host, a malformed pin and two hosts are refusals`, () => {
    expect(() => bindSyncHost([gitlabHost()], "gitlab.other.test\n")).toThrow("this device expects gitlab.other.test (.exocortex/exosync-host)");
    expect(() => bindSyncHost([gitlabHost()], "https://gitlab.stand.test/\n")).toThrow("invalid expected-host file .exocortex/exosync-host");
    expect(() => bindSyncHost([gitlabHost(), githubHost()], `${GL}\n`)).toThrow("one vault syncs with one host");
  });

  it(`B5 ${R} an empty set binds to the pinned host; its platform follows the host`, () => {
    expect(bindSyncHost([], `${GL}\n`).platform).toBe("gitlab");
    expect(bindSyncHost([], null).platform).toBe("github");
  });

  it(`B6 ${R} the pin is read through vault.adapter; absent ⇒ null`, async () => {
    const adapter = new InMemoryAdapter();
    expect(await readExpectedHostText(adapter as never)).toBeNull();
    adapter.mkdirAll(".exocortex");
    adapter.files.set(".exocortex/exosync-host", `${GL}\n`);
    expect(await readExpectedHostText(adapter as never)).toBe(`${GL}\n`);
  });
});

describe("writeExpectedHost — the device pin through vault.adapter, desktop and mobile (req de7e45bc п. 1, 7)", () => {
  it(`W1 ${R} pins the host lower-cased in .exocortex/exosync-host — read back, it binds a GitLab set`, async () => {
    const adapter = new InMemoryAdapter();
    expect(await writeExpectedHost(adapter as never, "  GitLab.Stand.Test  ")).toBe(GL);
    expect(adapter.files.get(".exocortex/exosync-host")).toBe(`${GL}\n`);
    const pin = await readExpectedHostText(adapter as never);
    expect(bindSyncHost([gitlabHost()], pin)).toEqual({ host: GL, platform: "gitlab", expectedHostSource: "device" });
  });

  it(`W2 ${R} a blank value removes the pin — the device expects github.com again`, async () => {
    const adapter = new InMemoryAdapter();
    await writeExpectedHost(adapter as never, GL);
    expect(await writeExpectedHost(adapter as never, "   ")).toBeNull();
    expect(adapter.files.has(".exocortex/exosync-host")).toBe(false);
    expect(await readExpectedHostText(adapter as never)).toBeNull();
  });

  it(`W3 ${R} a value the core parser refuses throws and leaves the pin unchanged`, async () => {
    const adapter = new InMemoryAdapter();
    await writeExpectedHost(adapter as never, GL);
    for (const bad of ["https://gitlab.stand.test/", "a.test\nb.test", "gitlab.stand.test/group"]) {
      await expect(writeExpectedHost(adapter as never, bad)).rejects.toThrow("invalid expected-host file");
    }
    expect(adapter.files.get(".exocortex/exosync-host")).toBe(`${GL}\n`);
  });
});

describe("syncRemoteFor — the secret of the bound platform (req de7e45bc п. 4)", () => {
  it(`S1 ${R} GitHub reads «pat» and keeps the engine's GitHub default (no remote factory)`, async () => {
    const remote = await syncRemoteFor(
      appWithSecrets({ pat: GITHUB_PAT, [GITLAB_PAT_SECRET_KEY]: GITLAB_TOKEN }),
      GITHUB_DEFAULT_BINDING,
    );
    expect(remote.token).toBe(GITHUB_PAT);
    expect(remote.remoteFor).toBeUndefined();
    expect(secretKeyFor("github")).toBe("pat");
    expect(tokenNameFor(GITHUB_DEFAULT_BINDING)).toBe("a GitHub PAT");
  });

  it(`S2 ${R} GitLab reads «gitlab-pat» only — the GitHub PAT never rides a GitLab request`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "A" }, { token: GITLAB_TOKEN });
    const log: RecordedRequest[] = [];
    requestUrlMock.mockImplementation(fakeGitLabRequestUrl([stand], log));
    const binding = { host: GL, platform: "gitlab" as const, expectedHostSource: "device" as const };
    const remote = await syncRemoteFor(
      appWithSecrets({ pat: GITHUB_PAT, [GITLAB_PAT_SECRET_KEY]: GITLAB_TOKEN }),
      binding,
    );
    expect(remote.token).toBe(GITLAB_TOKEN);
    expect(tokenNameFor(binding)).toBe(`a GitLab token for ${GL}`);
    const provider = providerOf(remote);
    expect(await provider.headSha("main")).toBe(stand.headSha());
    expect(log.length).toBeGreaterThan(0);
    for (const r of log) {
      expect(JSON.stringify(r)).not.toContain(GITHUB_PAT);
      expect(r.headers.Authorization).toBe(`Bearer ${GITLAB_TOKEN}`);
    }
    expect(remote.redact(`x ${GITLAB_TOKEN} y`)).toBe("x ***REDACTED*** y");
  });

  it(`S3 ${R} no GitLab secret ⇒ token null and a transport that refuses before requestUrl — the GitHub PAT is not substituted`, async () => {
    const remote = await syncRemoteFor(appWithSecrets({ pat: GITHUB_PAT }), {
      host: GL,
      platform: "gitlab",
      expectedHostSource: "device",
    });
    expect(remote.token).toBeNull();
    await expect(remote.transport({ method: "GET", url: `https://${GL}/api/v4/version` })).rejects.toThrow(
      `no GitLab token for ${GL} is stored; no request was made`,
    );
    // A stored EMPTY secret (a hand-edited data.local.json) is no token either.
    const empty = await syncRemoteFor(appWithSecrets({ [GITLAB_PAT_SECRET_KEY]: "" }), {
      host: GL,
      platform: "gitlab",
      expectedHostSource: "device",
    });
    expect(empty.token).toBeNull();
    await expect(empty.transport({ method: "GET", url: `https://${GL}/api/v4/version` })).rejects.toThrow(
      `no GitLab token for ${GL} is stored; no request was made`,
    );
    expect(requestUrlMock).not.toHaveBeenCalled();
  });

  it(`S1b ${R} the GitHub binding reads «pat» only, sends it as Bearer and masks it; a GitLab secret is never used for GitHub`, async () => {
    const only = await syncRemoteFor(appWithSecrets({ [GITLAB_PAT_SECRET_KEY]: GITLAB_TOKEN }), GITHUB_DEFAULT_BINDING);
    expect(only.token).toBeNull();
    requestUrlMock.mockResolvedValue({ status: 200, headers: {}, text: "{}", json: {}, arrayBuffer: new ArrayBuffer(0) });
    await only.transport({ method: "GET", url: "https://api.github.com/repos/o/r" });
    const anon = requestUrlMock.mock.calls[0][0] as { headers: Record<string, string> };
    expect(anon.headers.Authorization).toBeUndefined();

    const remote = await syncRemoteFor(appWithSecrets({ pat: GITHUB_PAT }), GITHUB_DEFAULT_BINDING);
    await remote.transport({ method: "GET", url: "https://api.github.com/repos/o/r" });
    const sent = requestUrlMock.mock.calls[1][0] as { headers: Record<string, string> };
    expect(sent.headers.Authorization).toBe(`Bearer ${GITHUB_PAT}`);
    expect(remote.redact(`x ${GITHUB_PAT} y`)).toBe("x ***REDACTED*** y");
  });
});

describe("the GitLab provider over the plugin transport on the stand (req de7e45bc п. 2, 3, 6)", () => {
  it(`P1 ${R} head, commit, tree pages, raw bytes, blob id, archive and batch commit — all on the GitLab host`, async () => {
    const files: Record<string, string | Buffer> = { "bin.dat": Buffer.from([0, 255, 128, 65]), "кириллица.md": "К" };
    for (let i = 0; i < 130; i++) files[`notes/n${String(i).padStart(3, "0")}.md`] = `note ${i}`;
    const stand = new FakeGitLabRepo(files, { token: GITLAB_TOKEN });
    const log: RecordedRequest[] = [];
    requestUrlMock.mockImplementation(fakeGitLabRequestUrl([stand], log));
    const remote = await syncRemoteFor(appWithSecrets({ [GITLAB_PAT_SECRET_KEY]: GITLAB_TOKEN }), {
      host: GL,
      platform: "gitlab",
      expectedHostSource: "device",
    });
    const provider = providerOf(remote);

    const head = await provider.headSha("main");
    expect(head).toBe(stand.headSha());
    const commit = await provider.commit(head);
    const tree = await provider.listTree(commit.treeId);
    expect(tree.length).toBe(132);
    const bin = must(tree.find((e) => e.path === "bin.dat"));
    expect([...(await provider.blobBytes(bin.blobSha))]).toEqual([0, 255, 128, 65]);
    expect(await provider.blobIdAt("кириллица.md", head)).toBe(must(tree.find((e) => e.path === "кириллица.md")).blobSha);

    const archive = await provider.archive(head);
    expect(archive.commitSha).toBe(head);
    expect(archive.files.length).toBe(132);

    const next = await provider.commitBatch({
      branch: "main",
      examinedHead: head,
      writes: new Map([["new.md", "fresh"]]),
      deletions: ["notes/n000.md"],
      message: "plugin batch",
    });
    expect(stand.headSha()).toBe(next);
    expect(stand.headText("new.md")).toBe("fresh");
    expect(stand.headText("notes/n000.md")).toBeUndefined();

    expect(log.filter((r) => isGitHubHost(r.url))).toEqual([]);
    expect(log.every((r) => new URL(r.url).host === GL)).toBe(true);
    // The TRANSPORT adds no Sec-Fetch-* header. What the layer BELOW requestUrl
    // adds is invisible to this stand (ems__Bug 68b1c4a1 п. 3): measured live on
    // 10.12.2026, Obsidian desktop's requestUrl itself sends Sec-Fetch-Mode:
    // no-cors and gitlab.com answers the archive with 406 — see the docstring of
    // GitLabRequestUrlTransport. The plugin's sync commands do not read the archive.
    expect(log.some((r) => Object.keys(r.headers).some((k) => k.toLowerCase().startsWith("sec-fetch")))).toBe(false);
    expect(log.some((r) => r.url.includes("/repository/archive.tar.gz"))).toBe(true);
    expect(log.some((r) => r.method === "POST" && r.url.endsWith("/repository/commits"))).toBe(true);
  });
});
