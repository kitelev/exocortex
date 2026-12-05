/**
 * GitLab reader mode in the core (req ee0da967-379c-4473-86a5-44f972cea23d,
 * RFC abf58840 §Ч5, AC4): a pull-only list line may name a GitLab group with a
 * dot, and a write the SERVER refuses for lack of rights (a `read_api` token —
 * `insufficient_scope`; a protected branch) ends the unit with the write-right
 * and reader-mode hint — not `auth-required`, not token advice.
 *
 * The write path of GitLab arrives with phase Ф4, so the refused write is
 * produced here by a provider whose `commitBatch` sends the commits request to
 * the FakeGitLab stand — the server half (status, body, classification) is the
 * production one. Mutants: GitLabReaderMode.spec.json.
 */

import {
  GitLabRemoteRepository,
  PullOnlyListError,
  SyncEngine,
  parsePullOnlyList,
  type RestCommitTransport,
  type SyncRepoSpec,
} from "../../../../../src";
import { FakeGitLabRepo } from "../fakeGitLab";
import { FakeLocalFiles, FakeWatermarkStore, alwaysMaterialized, mdAsset, sha1Hex } from "../fakeGitHub";
import { standTransport, type FetchLike } from "./gitlabStandTransport";

const REQ = "@req:ee0da967-379c-4473-86a5-44f972cea23d";

const fetchOf = (stand: FakeGitLabRepo): FetchLike => (url, init) => stand.fetch(url, init);

/** The read half is the production provider; the write sends the Ф4-shaped request to the stand. */
class WritingGitLab extends GitLabRemoteRepository {
  constructor(
    private readonly tr: RestCommitTransport,
    private readonly stand: FakeGitLabRepo,
  ) {
    super({ transport: tr, host: stand.host, projectPath: stand.projectPath });
  }

  override async commitBatch(): Promise<string> {
    await this.tr({
      method: "POST",
      url: `${this.stand.projectUrl}/repository/commits`,
      contentType: "application/json",
      body: JSON.stringify({
        branch: "main",
        commit_message: "exosync",
        actions: [{ action: "update", file_path: "assets/a.md", content: "local edit" }],
      }),
    });
    return "unreachable";
  }
}

function pushRun(stand: FakeGitLabRepo): { engine: SyncEngine; spec: SyncRepoSpec; local: FakeLocalFiles } {
  const spec: SyncRepoSpec = {
    owner: "group",
    repo: "repo",
    branch: "main",
    repoKey: "group/repo#main",
    localPath: "assetspaces/group/repo",
  };
  const local = new FakeLocalFiles({ "assets/a.md": mdAsset("u1") });
  const transport = standTransport(fetchOf(stand));
  const engine = new SyncEngine({
    transport,
    watermarkStore: new FakeWatermarkStore(),
    materializationCheck: alwaysMaterialized(),
    localFilesFor: () => local,
    sha1: sha1Hex,
    remoteFor: (_s, t) => new WritingGitLab(t, stand),
  });
  return { engine, spec, local };
}

describe("GitLab reader mode — core (req ee0da967)", () => {
  it(`R1 ${REQ} a pull-only line may name a group with a dot`, () => {
    expect(parsePullOnlyList("my.group/repo\n")).toEqual([{ key: "my.group/repo", line: 1 }]);
    expect(parsePullOnlyList("a.b.c/repo.x\n")).toEqual([{ key: "a.b.c/repo.x", line: 1 }]);
  });

  // A separate axis (not a second half of R1): the two charset mutants then
  // red different axes, and the matrix proves both edges.
  it(`R3 ${REQ} a leading dot in the group stays refused (and so ..)`, () => {
    expect(() => parsePullOnlyList(".group/repo\n")).toThrow(PullOnlyListError);
    expect(() => parsePullOnlyList("../repo\n")).toThrow(PullOnlyListError);
    expect(parsePullOnlyList("group/repo\n")).toEqual([{ key: "group/repo", line: 1 }]);
  });

  const refusals: Array<[string, ConstructorParameters<typeof FakeGitLabRepo>[1]]> = [
    ["a read_api token (insufficient_scope)", { tokenScopes: ["read_api"] }],
    ["a protected branch", { protectedBranches: ["main"] }],
  ];
  for (const [name, opts] of refusals) {
    it(`R2 ${REQ} a write the server refuses for ${name} names the missing write right and the reader mode — not auth-required`, async () => {
      const stand = new FakeGitLabRepo({ "assets/a.md": mdAsset("u1") }, opts);
      const { engine, spec, local } = pushRun(stand);
      expect((await engine.sync(spec)).status).toBe("synced");
      local.files.set("assets/a.md", mdAsset("u1", "local edit"));
      const out = await engine.sync(spec, "push");
      expect(stand.requests.some((r) => r.method === "POST" && r.path.endsWith("/repository/commits"))).toBe(true);
      expect(out.status).toBe("error");
      expect(out.detail).toContain("HTTP 403");
      expect(out.detail).toContain("this token may read but not push to the repository");
      expect(out.detail).not.toMatch(/expired, revoked or under-scoped/);
    });
  }

  it(`R4 ${REQ} the read-only hint ends the unit's error — nothing after it, no token advice of any wording`, async () => {
    const stand = new FakeGitLabRepo({ "assets/a.md": mdAsset("u1") }, { tokenScopes: ["read_api"] });
    const { engine, spec, local } = pushRun(stand);
    expect((await engine.sync(spec)).status).toBe("synced");
    local.files.set("assets/a.md", mdAsset("u1", "local edit"));
    const out = await engine.sync(spec, "push");
    // The whole detail, anchored at both ends: the unit, the server's refusal
    // as the transport printed it, then the hint — no words anywhere between.
    expect(out.detail).toMatch(
      /^group\/repo@main: the server refused the write — GitLab request POST https:\/\/\S+\/repository\/commits → HTTP 403: \{"error":"insufficient_scope"[^{}]*\} — this token may read but not push to the repository \(a read-only token or a protected branch\); to only read it, mark it pull-only: a "group\/repo" line in \.exocortex\/exosync-pull-only$/,
    );
  });
});
