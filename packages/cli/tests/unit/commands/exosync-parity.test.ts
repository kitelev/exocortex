/**
 * @jest-environment node
 *
 * Unit tests for `exocortex exosync-parity` (ExoSync E1, RFC 4e4dc453
 * Phase E). Exercises the exported `runExosyncParity` core with a temp
 * vault on the real node fs + an injected fake GitHub transport — no
 * network, no process.exit.
 */
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import * as path from "node:path";
import type { RestCommitTransport } from "@kitelev/exocortex-core";
import {
  collectVaultSpecs,
  runExosyncParity,
  type ExosyncParityOptions,
} from "../../../src/commands/exosync-parity";

const ASSET_SPACE_CLASS_UID = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";
const OWNER = "test-owner";
const REPO = "exoas-parity";
const MOUNT = `assetspaces/${OWNER}/${REPO}`;
const FAKE_PAT = "ghp_" + "C".repeat(36);

function gitBlobShaSync(content: string): string {
  const body = Buffer.from(content, "utf-8");
  return createHash("sha1")
    .update(Buffer.concat([Buffer.from(`blob ${body.byteLength}\0`), body]))
    .digest("hex");
}

/** Where a parked mount is moved to — deliberately OUTSIDE `assetspaces/`. */
const PARKED = `.exocortex/parked/${OWNER}/${REPO}`;

const FILE_A = "assets/a.md";
const CONTENT_A = `---\nexo__Asset_uid: u-a\n---\n\nbody A\n`;

/** Minimal read-side Git Data API fake for ONE repo at a fixed head. */
function fakeTransport(files: Record<string, string>): RestCommitTransport {
  const headSha = "a".repeat(40);
  const treeSha = "b".repeat(40);
  const blobs = new Map(
    Object.entries(files).map(([p, c]) => [gitBlobShaSync(c), c] as const),
  );
  return async (req) => {
    const { method, url } = req;
    if (method === "GET" && /\/git\/refs\/heads\//.test(url)) {
      if (!url.includes(`/repos/${OWNER}/${REPO}/`)) {
        throw new Error(`GitHub request GET ${url} → HTTP 404: Not Found`);
      }
      return { status: 200, json: { object: { sha: headSha } } };
    }
    if (method === "GET" && url.includes(`/git/commits/${headSha}`)) {
      return {
        status: 200,
        json: { sha: headSha, tree: { sha: treeSha }, parents: [] },
      };
    }
    if (method === "GET" && url.includes(`/git/trees/${treeSha}`)) {
      return {
        status: 200,
        json: {
          truncated: false,
          tree: Object.entries(files).map(([p, c]) => ({
            path: p,
            type: "blob",
            sha: gitBlobShaSync(c),
            size: Buffer.byteLength(c, "utf-8"),
          })),
        },
      };
    }
    const blobMatch = /\/git\/blobs\/([0-9a-f]{40})/.exec(url);
    if (method === "GET" && blobMatch) {
      const content = blobs.get(blobMatch[1]);
      if (content === undefined) {
        throw new Error(`GitHub request GET ${url} → HTTP 404: Not Found`);
      }
      return {
        status: 200,
        json: {
          content: Buffer.from(content, "utf-8").toString("base64"),
          encoding: "base64",
        },
      };
    }
    throw new Error(`GitHub request ${method} ${url} → HTTP 404: unhandled`);
  };
}

interface VaultFixture {
  vault: string;
  cleanup: () => void;
}

function makeVault(opts: {
  mountFiles?: Record<string, string>;
  /** Same files, but under {@link PARKED} instead of {@link MOUNT}. */
  parkedFiles?: Record<string, string>;
  watermarkFiles?: Record<string, string>;
  /**
   * The commit this device last synced. Defaults to the fake remote's head, so
   * a test must opt IN to a drifted device copy — the freshness verdict is then
   * driven by the fixture, not by a coincidence of two hard-coded constants.
   */
  watermarkSha?: string;
  declaration?: boolean;
  /**
   * A SECOND declaration, materialized at its derived path — i.e. an ACTIVE
   * AssetSpace living in the same vault as the parked one. Lets a single run
   * observe both branches at once instead of inferring one from the other.
   */
  activeRepo?: string;
}): VaultFixture {
  const vault = mkdtempSync(path.join(tmpdir(), "exosync-parity-test-"));
  if (opts.declaration !== false) {
    writeFileSync(
      path.join(vault, "space-decl.md"),
      `---\nexo__Asset_uid: decl-uid\nexo__Instance_class:\n  - "[[${ASSET_SPACE_CLASS_UID}]]"\nexo__AssetSpace_source: https://github.com/${OWNER}/${REPO}\n---\n\nDeclaration\n`,
    );
  }
  if (opts.activeRepo !== undefined) {
    writeFileSync(
      path.join(vault, "space-decl-active.md"),
      `---\nexo__Asset_uid: decl-uid-active\nexo__Instance_class:\n  - "[[${ASSET_SPACE_CLASS_UID}]]"\nexo__AssetSpace_source: https://github.com/${OWNER}/${opts.activeRepo}\n---\n\nActive declaration\n`,
    );
    const full = path.join(vault, "assetspaces", OWNER, opts.activeRepo, FILE_A);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, CONTENT_A);
  }
  for (const [rel, content] of Object.entries(opts.mountFiles ?? {})) {
    const full = path.join(vault, MOUNT, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  for (const [rel, content] of Object.entries(opts.parkedFiles ?? {})) {
    const full = path.join(vault, PARKED, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  if (opts.watermarkFiles !== undefined) {
    const wmDir = path.join(vault, ".obsidian", "plugins", "exocortex");
    mkdirSync(wmDir, { recursive: true });
    const record = {
      lastSyncedSha: opts.watermarkSha ?? "a".repeat(40),
      rootTreeSha: "b".repeat(40),
      files: Object.entries(opts.watermarkFiles).map(([p, c]) => ({
        path: p,
        blobSha: gitBlobShaSync(c),
      })),
    };
    writeFileSync(
      path.join(wmDir, "exosync-watermarks.local.json"),
      JSON.stringify({
        version: 1,
        repos: { [`${OWNER}/${REPO}#main`]: record },
      }),
    );
  }
  return { vault, cleanup: () => rmSync(vault, { recursive: true, force: true }) };
}

function run(
  vault: string,
  remoteFiles: Record<string, string>,
  over: Partial<ExosyncParityOptions> = {},
  transport?: RestCommitTransport,
): Promise<{ code: number; lines: string[]; errLines: string[]; both: string[] }> {
  const lines: string[] = [];
  const errLines: string[] = [];
  // Both sinks in the order they were written — what a caller merging the
  // streams (`2>&1`) reads (ticket 0b24c5d1).
  const both: string[] = [];
  return runExosyncParity(
    { vault, token: FAKE_PAT, ...over },
    {
      transportFactory: () => transport ?? fakeTransport(remoteFiles),
      out: (l) => {
        lines.push(l);
        both.push(l);
      },
      err: (l) => {
        errLines.push(l);
        both.push(l);
      },
      env: {},
    },
  ).then((code) => ({ code, lines, errLines, both }));
}

/**
 * Wraps a transport to count the `GET git/refs/heads/*` calls it sees, both in
 * total and PER REPO — the per-repo tally is what makes "no extra call on behalf
 * of an active repo" a measurement rather than an inference.
 */
function countingRefs(inner: RestCommitTransport): {
  transport: RestCommitTransport;
  refsCalls: () => number;
  refsFor: (repo: string) => number;
} {
  let calls = 0;
  const byRepo = new Map<string, number>();
  return {
    transport: async (req) => {
      const m = /\/repos\/[^/]+\/([^/]+)\/git\/refs\/heads\//.exec(req.url);
      if (req.method === "GET" && m !== null) {
        calls++;
        byRepo.set(m[1], (byRepo.get(m[1]) ?? 0) + 1);
      }
      return inner(req);
    },
    refsCalls: () => calls,
    refsFor: (repo) => byRepo.get(repo) ?? 0,
  };
}

describe("collectVaultSpecs", () => {
  it("collects materialized declarations through the shared classification core", () => {
    const fx = makeVault({ mountFiles: { [FILE_A]: CONTENT_A } });
    try {
      const { specs } = collectVaultSpecs(fx.vault);
      expect(specs).toEqual([
        {
          owner: OWNER,
          repo: REPO,
          branch: "main",
          repoKey: `${OWNER}/${REPO}#main`,
          localPath: MOUNT,
        },
      ]);
    } finally {
      fx.cleanup();
    }
  });

  it("skips declarations whose mount folder is not materialized", () => {
    const fx = makeVault({});
    try {
      expect(collectVaultSpecs(fx.vault).specs).toEqual([]);
    } finally {
      fx.cleanup();
    }
  });
});

/**
 * Parking safety (T3a — AC5 of task d8371554).
 *
 * Moving a mount out of the DERIVED path `assetspaces/<owner>/<repo>` and into
 * `.exocortex/parked/<owner>/<repo>` must be INERT for ExoSync: the AssetSpace
 * must not be enumerated as a sync unit, so its deletion set is never computed
 * and `push` never deletes its files on the remote.
 *
 * The guard being locked here is the `existsSync` gate in `collectVaultSpecs`,
 * which sits BETWEEN `offer()` and `commit()`. Its sibling — the plugin's
 * `adapter.exists` gate in `SyncDepsFactory.collectSyncRepoSpecs` — is a
 * different function using a different primitive, so it is locked by its own
 * check in `packages/obsidian-plugin/tests/unit/sync/SyncDepsFactory.test.ts`;
 * green here says nothing about green there.
 *
 * The fixture declares only `exo__AssetSpace_source`; `localPath` is DERIVED by
 * `AssetSpacePathDeriver` inside `classifySpaceDeclaration`. A hand-written
 * `localPath` would keep this suite green against a dead deriver.
 */
describe("parking is invisible to sync-unit enumeration @req:4eca4900-fd1f-42d2-a111-46f90a35d6f4", () => {
  it("does not enumerate an AssetSpace whose mount was parked out of the derived path", () => {
    const fx = makeVault({ parkedFiles: { [FILE_A]: CONTENT_A } });
    try {
      // Precondition — the copy really is on disk, just not where the derived
      // path points. Without this the assertion below would be vacuous.
      expect(existsSync(path.join(fx.vault, PARKED, FILE_A))).toBe(true);
      expect(existsSync(path.join(fx.vault, MOUNT))).toBe(false);

      expect(collectVaultSpecs(fx.vault).specs).toEqual([]);
    } finally {
      fx.cleanup();
    }
  });

  it("negative control — the same declaration IS enumerated at the derived path", () => {
    const fx = makeVault({ mountFiles: { [FILE_A]: CONTENT_A } });
    try {
      expect(collectVaultSpecs(fx.vault).specs).toEqual([
        {
          owner: OWNER,
          repo: REPO,
          branch: "main",
          repoKey: `${OWNER}/${REPO}#main`,
          localPath: MOUNT,
        },
      ]);
    } finally {
      fx.cleanup();
    }
  });

  it("a parked copy does not resurrect enumeration when the mount is also absent", () => {
    // Both shapes at once: the declaration is present, a full copy of the mount
    // sits in the park, and NOTHING is materialized — so `push` for this repo is
    // never even considered, let alone given a deletion set.
    const fx = makeVault({
      parkedFiles: { [FILE_A]: CONTENT_A, "assets/b.md": CONTENT_A },
    });
    try {
      const { specs, warnings } = collectVaultSpecs(fx.vault);
      expect(specs).toEqual([]);
      expect(warnings).toEqual([]); // parking is silent, not a warning
    } finally {
      fx.cleanup();
    }
  });
});

/**
 * Visibility of a parked AssetSpace's staleness (req 75dba148).
 *
 * Sibling req `4eca4900` (above) locks the *silence*: a parked mount must never
 * become a sync unit. This block locks the *signal* that silence made necessary —
 * a frozen copy converges never, so the one explicit "am I in sync?" probe has
 * to say how far it drifted, while an ACTIVE repo gets no such verdict at all.
 *
 * Everything runs through the real exported `collectVaultSpecs` /
 * `runExosyncParity` over a real temp vault on the real node fs; only the GitHub
 * transport is faked, which is what makes the refs-call budget countable.
 */
describe("parked AssetSpaces report their staleness @req:75dba148-15c4-401e-a7b5-be2392557c58", () => {
  it("enumerates a parked declaration into `parked`, never into the sync units", () => {
    const fx = makeVault({ parkedFiles: { [FILE_A]: CONTENT_A } });
    try {
      // Precondition — the copy is on disk, just not where the derived path
      // points. Without it the assertions below could pass vacuously.
      expect(existsSync(path.join(fx.vault, PARKED, FILE_A))).toBe(true);
      expect(existsSync(path.join(fx.vault, MOUNT))).toBe(false);

      const { specs, parked, warnings } = collectVaultSpecs(fx.vault);
      expect(specs).toEqual([]); // still not a sync unit — req 4eca4900 holds
      expect(parked).toEqual([
        {
          owner: OWNER,
          repo: REPO,
          branch: "main",
          repoKey: `${OWNER}/${REPO}#main`,
          localPath: MOUNT,
        },
      ]);
      expect(warnings).toEqual([]); // parking is a state, not a warning
    } finally {
      fx.cleanup();
    }
  });

  it("negative control — an ACTIVE declaration is a sync unit and is absent from `parked`", () => {
    const fx = makeVault({ mountFiles: { [FILE_A]: CONTENT_A } });
    try {
      const { specs, parked } = collectVaultSpecs(fx.vault);
      expect(specs).toHaveLength(1);
      expect(parked).toEqual([]);
    } finally {
      fx.cleanup();
    }
  });

  it("reports BEHIND with both SHAs when the remote moved past the parked copy", async () => {
    const fx = makeVault({
      parkedFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: {},
      watermarkSha: "d".repeat(40), // the remote head is "a"×40 → drifted
    });
    try {
      const { lines } = await run(fx.vault, { [FILE_A]: CONTENT_A });
      const text = lines.join("\n");
      expect(text).toMatch(/Parked AssetSpaces \(frozen on this device/);
      expect(text).toMatch(
        new RegExp(`${OWNER}/${REPO}#main: BEHIND — parked at ddddddd, remote head is aaaaaaa`),
      );
    } finally {
      fx.cleanup();
    }
  });

  it("reports current when the parked copy still is the remote head", async () => {
    const fx = makeVault({
      parkedFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: {}, // watermark sha defaults to the fake remote head
    });
    try {
      const { lines } = await run(fx.vault, { [FILE_A]: CONTENT_A });
      expect(lines.join("\n")).toMatch(
        new RegExp(`${OWNER}/${REPO}#main: current — parked at aaaaaaa`),
      );
    } finally {
      fx.cleanup();
    }
  });

  it("canary — an unreachable remote reports unknown, NEVER current", async () => {
    const fx = makeVault({
      parkedFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: {},
    });
    try {
      const offline: RestCommitTransport = async () => {
        throw new Error("getaddrinfo ENOTFOUND api.github.com");
      };
      const { lines } = await run(fx.vault, {}, {}, offline);
      const text = lines.join("\n");
      expect(text).toMatch(
        new RegExp(`${OWNER}/${REPO}#main: unknown — remote unreachable`),
      );
      // The whole point of the third value: silence must not read as freshness.
      expect(text).not.toMatch(/: current —/);
    } finally {
      fx.cleanup();
    }
  });

  it("costs exactly ONE refs call per parked repo, and still exits 2 with no sync units", async () => {
    const fx = makeVault({
      parkedFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: {},
      watermarkSha: "d".repeat(40),
    });
    try {
      // No materialized mount ⇒ no parity round ⇒ every refs call observed here
      // was made on the parked repo's behalf. That is what makes the budget
      // countable instead of inferred.
      const counted = countingRefs(fakeTransport({ [FILE_A]: CONTENT_A }));
      const { code, lines } = await run(fx.vault, {}, {}, counted.transport);

      expect(counted.refsCalls()).toBe(1);
      expect(code).toBe(2); // staleness is informational — the exit contract is untouched
      const text = lines.join("\n");
      expect(text).toMatch(/BEHIND — parked at ddddddd/);
      expect(text).toMatch(/Nothing to check/); // …and the old message still stands
    } finally {
      fx.cleanup();
    }
  });

  it("negative control — an ACTIVE repo gets no staleness verdict at all", async () => {
    const fx = makeVault({
      mountFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: { [FILE_A]: CONTENT_A },
      watermarkSha: "d".repeat(40), // drifted — yet it must still say nothing
    });
    try {
      const { lines } = await run(fx.vault, { [FILE_A]: CONTENT_A });
      const text = lines.join("\n");
      // A drifted ACTIVE repo is the parity round's business; it converges on the
      // next sync, so a staleness verdict here would be noise, not signal.
      expect(text).not.toMatch(/Parked AssetSpaces/);
      expect(text).not.toMatch(/BEHIND — parked at/);
    } finally {
      fx.cleanup();
    }
  });

  it("mixed vault — the parked repo costs ONE refs call and the ACTIVE one costs no extra", async () => {
    const ACTIVE_REPO = "exoas-active";
    const fx = makeVault({
      parkedFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: {},
      watermarkSha: "d".repeat(40),
      activeRepo: ACTIVE_REPO,
    });
    try {
      // One vault, both branches, one run — so the discrimination is observed
      // rather than inferred from two separately-shaped fixtures.
      const counted = countingRefs(fakeTransport({ [FILE_A]: CONTENT_A }));
      const { lines } = await run(fx.vault, {}, {}, counted.transport);

      // The parked repo: exactly the one staleness call (it is not a sync unit,
      // so the parity round never touches it).
      expect(counted.refsFor(REPO)).toBe(1);
      // The active repo: exactly the parity round's own head read — the parked
      // feature adds nothing on its behalf.
      expect(counted.refsFor(ACTIVE_REPO)).toBe(1);

      const text = lines.join("\n");
      expect(text).toMatch(new RegExp(`${OWNER}/${REPO}#main: BEHIND`));
      expect(text).not.toMatch(new RegExp(`${OWNER}/${ACTIVE_REPO}#main: (BEHIND|current|unknown) —`));
    } finally {
      fx.cleanup();
    }
  });

  it("J4 --json prints no document on the empty-vault path when nothing is parked", async () => {
    // Locks the `parkedVerdicts.length > 0` guard: without it this path would
    // start emitting `{"parked": []}`, which the pre-parked CLI never printed.
    // ticket 0b24c5d1 — "Nothing to check" is a diagnostic: stderr, not stdout.
    const fx = makeVault({ declaration: false });
    try {
      const { code, lines, errLines } = await run(fx.vault, {}, { json: true });
      expect(code).toBe(2);
      expect(lines).toEqual([]);
      expect(errLines.join("\n")).toMatch(/Nothing to check/);
    } finally {
      fx.cleanup();
    }
  });

  it("J5 --json carries the parked verdicts on the all-parked path too — the document alone on stdout, after the diagnostics", async () => {
    // ticket 0b24c5d1 — the all-parked branch has its own write of the
    // document; "Nothing to check" and the quota line go to stderr BEFORE it.
    const fx = makeVault({
      parkedFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: {},
      watermarkSha: "d".repeat(40),
    });
    try {
      const { code, lines, errLines, both } = await run(
        fx.vault,
        { [FILE_A]: CONTENT_A },
        { json: true },
      );
      expect(code).toBe(2);
      expect(lines).toHaveLength(1);
      expect(errLines.join("\n")).toMatch(/Nothing to check/);
      expect(errLines.some((l) => l.startsWith("[ExoSync quota] "))).toBe(true);
      expect(both[both.length - 1]).toBe(lines[0]);
      const json = JSON.parse(lines.join("\n")) as {
        parked: { repoKey: string; freshness: string }[];
      };
      expect(json.parked).toHaveLength(1);
      expect(json.parked[0]).toMatchObject({
        repoKey: `${OWNER}/${REPO}#main`,
        freshness: "behind",
      });
    } finally {
      fx.cleanup();
    }
  });

  it("J8 @req:e312155b-b14b-4a3b-9320-ccdc4dfe65fd without --json the all-parked path prints no JSON document — the human report only", async () => {
    // Locks the `opts.json === true` conjunct of the all-parked document
    // write: without it the human report would end with `{"parked": …}`.
    const fx = makeVault({
      parkedFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: {},
      watermarkSha: "d".repeat(40),
    });
    try {
      const { code, lines, errLines } = await run(fx.vault, {
        [FILE_A]: CONTENT_A,
      });
      expect(code).toBe(2);
      expect(lines.join("\n")).toMatch(/Nothing to check/);
      expect(lines.filter((l) => l.startsWith("{"))).toEqual([]);
      // req bd51bdfc — the hosts line (RFC abf58840 §Ч4) is on stderr in
      // every mode; nothing else is.
      expect(errLines.filter((l) => !l.startsWith("[ExoSync hosts] "))).toEqual([]);
    } finally {
      fx.cleanup();
    }
  });
});

describe("runExosyncParity", () => {
  it("exit 0 + M2=∅ on full parity", async () => {
    const fx = makeVault({
      mountFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: { [FILE_A]: CONTENT_A },
    });
    try {
      const { code, lines } = await run(fx.vault, { [FILE_A]: CONTENT_A });
      expect(code).toBe(0);
      expect(lines.join("\n")).toMatch(/M1=0, M2=∅ \(1 repo\(s\) checked\)/);
    } finally {
      fx.cleanup();
    }
  });

  it("exit 1 + pending-local-edit on a local divergence", async () => {
    const edited = CONTENT_A.replace("body A", "edited body");
    const fx = makeVault({
      mountFiles: { [FILE_A]: edited },
      watermarkFiles: { [FILE_A]: CONTENT_A },
    });
    try {
      const { code, lines } = await run(fx.vault, { [FILE_A]: CONTENT_A });
      expect(code).toBe(1);
      expect(lines.join("\n")).toMatch(/pending-local-edit: assets\/a\.md/);
    } finally {
      fx.cleanup();
    }
  });

  it("exit 2 (vacuous) when the repo has never synced on this device", async () => {
    const fx = makeVault({ mountFiles: { [FILE_A]: CONTENT_A } }); // no watermark
    try {
      const { code, lines } = await run(fx.vault, { [FILE_A]: CONTENT_A });
      expect(code).toBe(2);
      expect(lines.join("\n")).toMatch(/no-watermark|VACUOUS/);
    } finally {
      fx.cleanup();
    }
  });

  it("exit 2 when no materialized sync units exist", async () => {
    const fx = makeVault({ declaration: false });
    try {
      const { code, lines } = await run(fx.vault, {});
      expect(code).toBe(2);
      expect(lines.join("\n")).toMatch(/Nothing to check/);
    } finally {
      fx.cleanup();
    }
  });

  it("--json prints the full round record", async () => {
    const fx = makeVault({
      mountFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: { [FILE_A]: CONTENT_A },
    });
    try {
      const { code, lines } = await run(
        fx.vault,
        { [FILE_A]: CONTENT_A },
        { json: true },
      );
      expect(code).toBe(0);
      const json = JSON.parse(
        lines.filter((l) => l.startsWith("{")).join("\n"),
      ) as { version: number; ok: boolean };
      expect(json.version).toBe(1);
      expect(json.ok).toBe(true);
    } finally {
      fx.cleanup();
    }
  });

  it("J1 @req:e312155b-b14b-4a3b-9320-ccdc4dfe65fd --json: stdout is the document and nothing else; header and quota go to stderr", async () => {
    const fx = makeVault({
      mountFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: { [FILE_A]: CONTENT_A },
    });
    try {
      const { code, lines, errLines } = await run(
        fx.vault,
        { [FILE_A]: CONTENT_A },
        { json: true },
      );
      expect(code).toBe(0);
      // The WHOLE stdout parses — not "the line that starts with {".
      expect(lines).toHaveLength(1);
      expect((JSON.parse(lines.join("\n")) as { ok: boolean }).ok).toBe(true);
      expect(errLines.some((l) => l.startsWith("ExoSync parity check: 1 repo(s)"))).toBe(true);
      expect(errLines.some((l) => l.startsWith("[ExoSync quota] "))).toBe(true);
    } finally {
      fx.cleanup();
    }
  });

  it("J2 @req:e312155b-b14b-4a3b-9320-ccdc4dfe65fd --json: the document is the LAST write of the run (a `2>&1` caller gets it whole)", async () => {
    const fx = makeVault({
      mountFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: { [FILE_A]: CONTENT_A },
    });
    try {
      const { both } = await run(fx.vault, { [FILE_A]: CONTENT_A }, { json: true });
      expect(both.length).toBeGreaterThan(1);
      expect(both[both.length - 1]).toMatch(/^\{/);
      expect(both.slice(0, -1).filter((l) => l.startsWith("{"))).toEqual([]);
    } finally {
      fx.cleanup();
    }
  });

  it("J3 @req:e312155b-b14b-4a3b-9320-ccdc4dfe65fd without --json the human report keeps stdout and its order", async () => {
    const fx = makeVault({
      mountFiles: { [FILE_A]: CONTENT_A },
      watermarkFiles: { [FILE_A]: CONTENT_A },
    });
    try {
      const { lines, errLines } = await run(fx.vault, { [FILE_A]: CONTENT_A });
      // req bd51bdfc — the hosts line (RFC abf58840 §Ч4) is on stderr in
      // every mode; nothing else is.
      expect(errLines.filter((l) => !l.startsWith("[ExoSync hosts] "))).toEqual([]);
      expect(lines[0]).toMatch(/^ExoSync parity check: 1 repo\(s\)/);
      expect(lines[lines.length - 1]).toMatch(/^\[ExoSync quota\] /);
    } finally {
      fx.cleanup();
    }
  });

  it("requires a token (private sync units read as 404 without one)", async () => {
    const fx = makeVault({ mountFiles: { [FILE_A]: CONTENT_A } });
    try {
      await expect(
        runExosyncParity({ vault: fx.vault }, { env: {}, out: () => undefined }),
      ).rejects.toThrow(/GitHub token is required/);
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a non-existent vault path loudly", async () => {
    await expect(
      runExosyncParity(
        { vault: "/nonexistent/vault-path", token: FAKE_PAT },
        { env: {}, out: () => undefined },
      ),
    ).rejects.toThrow(/Vault path does not exist/);
  });
});
