/**
 * In-memory git object store for ExoSync test stands (RFC abf58840 Ф1t).
 *
 * Shared by the GitLab stand (`fakeGitLab.ts`); the GitHub stand
 * (`fakeGitHub.ts`) keeps its own maps for now — moving it here is a separate
 * leaf, so its 34 test files stay byte-identical.
 *
 * Production-shape by design: every object id is the REAL git SHA-1 of the
 * real git object encoding (`blob <n>\0…`, `tree <n>\0<mode> <name>\0<sha20>…`,
 * `commit <n>\0tree …\nparent …\nauthor …`). A stand that answers with real
 * ids lets a consumer compare a remote id with a locally computed
 * `gitBlobSha` exactly as it would against a real server.
 *
 * Limits (named, not hidden): history walks follow FIRST parents only (the
 * stores built by the stands are linear); file modes are 100644 / 40000 only.
 */

import { createHash } from "node:crypto";

export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const FILE_MODE = "100644";
const DIR_MODE = "40000";

export interface StoredCommit {
  sha: string;
  treeSha: string;
  parents: string[];
  message: string;
  authorName: string;
  authorEmail: string;
  /** Seconds since epoch (author = committer time in the stands). */
  time: number;
}

interface TreeEntry {
  mode: string;
  name: string;
  sha: string;
}

/** One entry of a recursive listing (directories included, as `ls-tree -r -t`). */
export interface ListedEntry {
  path: string;
  name: string;
  type: "blob" | "tree";
  mode: string;
  sha: string;
}

export type FileContent = string | Uint8Array;

export function toBytes(content: FileContent): Buffer {
  return typeof content === "string"
    ? Buffer.from(content, "utf-8")
    : Buffer.from(content);
}

function hashObject(type: string, body: Buffer): string {
  return createHash("sha1")
    .update(Buffer.concat([Buffer.from(`${type} ${body.byteLength}\0`), body]))
    .digest("hex");
}

/**
 * Git's tree order: entries sort by name, a DIRECTORY compared as if its name
 * ended in "/" (so "a-b" < "a.md" < "a/" < "a0").
 */
function treeSortKey(entry: { name: string; mode: string }): string {
  return entry.mode === DIR_MODE ? `${entry.name}/` : entry.name;
}

function compareTreeEntries(
  a: { name: string; mode: string },
  b: { name: string; mode: string },
): number {
  const ka = Buffer.from(treeSortKey(a), "utf-8");
  const kb = Buffer.from(treeSortKey(b), "utf-8");
  return Buffer.compare(ka, kb);
}

export class GitObjectStore {
  readonly blobs = new Map<string, Buffer>();
  readonly trees = new Map<string, TreeEntry[]>();
  readonly commits = new Map<string, StoredCommit>();
  readonly refs = new Map<string, string>();

  /** Deterministic clock for commit times (seconds). */
  private clock = 1_767_225_600; // 2026-01-01T00:00:00Z

  putBlob(content: FileContent): string {
    const bytes = toBytes(content);
    const sha = hashObject("blob", bytes);
    this.blobs.set(sha, bytes);
    return sha;
  }

  blob(sha: string): Buffer | undefined {
    return this.blobs.get(sha);
  }

  /** Builds the nested trees for a flat `path → blobSha` map; returns the root tree sha. */
  writeTree(flat: Map<string, string>): string {
    type Dir = { files: Map<string, string>; dirs: Map<string, Dir> };
    const root: Dir = { files: new Map(), dirs: new Map() };
    for (const [path, blobSha] of flat) {
      const parts = path.split("/");
      let dir = root;
      for (const part of parts.slice(0, -1)) {
        let next = dir.dirs.get(part);
        if (next === undefined) {
          next = { files: new Map(), dirs: new Map() };
          dir.dirs.set(part, next);
        }
        dir = next;
      }
      dir.files.set(parts[parts.length - 1], blobSha);
    }
    const write = (dir: Dir): string => {
      const entries: TreeEntry[] = [];
      for (const [name, sha] of dir.files) entries.push({ mode: FILE_MODE, name, sha });
      for (const [name, sub] of dir.dirs) entries.push({ mode: DIR_MODE, name, sha: write(sub) });
      entries.sort(compareTreeEntries);
      const body = Buffer.concat(
        entries.map((e) =>
          Buffer.concat([
            Buffer.from(`${e.mode} ${e.name}\0`, "utf-8"),
            Buffer.from(e.sha, "hex"),
          ]),
        ),
      );
      const sha = hashObject("tree", body);
      this.trees.set(sha, entries);
      return sha;
    };
    return write(root);
  }

  /** `path → blobSha` for a whole tree (blobs only). */
  readTreeFlat(treeSha: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const e of this.listTree(treeSha)) {
      if (e.type === "blob") out.set(e.path, e.sha);
    }
    return out;
  }

  /**
   * Recursive listing in `git ls-tree -r -t` order: depth-first, a directory
   * entry precedes its contents, siblings in git tree order.
   */
  listTree(treeSha: string): ListedEntry[] {
    const out: ListedEntry[] = [];
    const walk = (sha: string, prefix: string): void => {
      const entries = this.trees.get(sha);
      if (entries === undefined) throw new Error(`tree ${sha} not found`);
      for (const e of entries) {
        const path = prefix === "" ? e.name : `${prefix}/${e.name}`;
        if (e.mode === DIR_MODE) {
          out.push({ path, name: e.name, type: "tree", mode: e.mode, sha: e.sha });
          walk(e.sha, path);
        } else {
          out.push({ path, name: e.name, type: "blob", mode: e.mode, sha: e.sha });
        }
      }
    };
    walk(treeSha, "");
    return out;
  }

  writeCommit(input: {
    treeSha: string;
    parents: string[];
    message: string;
    authorName?: string;
    authorEmail?: string;
    time?: number;
  }): string {
    const time = input.time ?? this.clock++;
    const authorName = input.authorName ?? "Stand Author";
    const authorEmail = input.authorEmail ?? "author@stand.test";
    const ident = `${authorName} <${authorEmail}> ${time} +0000`;
    const lines = [`tree ${input.treeSha}`];
    for (const p of input.parents) lines.push(`parent ${p}`);
    lines.push(`author ${ident}`, `committer ${ident}`, "", input.message);
    const sha = hashObject("commit", Buffer.from(lines.join("\n"), "utf-8"));
    this.commits.set(sha, {
      sha,
      treeSha: input.treeSha,
      parents: [...input.parents],
      message: input.message,
      authorName,
      authorEmail,
      time,
    });
    return sha;
  }

  commit(sha: string): StoredCommit | undefined {
    return this.commits.get(sha);
  }

  /** Resolves a branch name or a full commit sha to a commit sha. */
  resolve(ref: string): string | undefined {
    const viaBranch = this.refs.get(ref);
    if (viaBranch !== undefined) return viaBranch;
    return this.commits.has(ref) ? ref : undefined;
  }

  /** Files of a commit: `path → blobSha`. */
  filesAt(commitSha: string): Map<string, string> {
    const commit = this.commits.get(commitSha);
    if (commit === undefined) throw new Error(`commit ${commitSha} not found`);
    return this.readTreeFlat(commit.treeSha);
  }

  /** Blob sha of one path at a commit, or undefined. */
  blobAt(commitSha: string, path: string): string | undefined {
    return this.filesAt(commitSha).get(path);
  }

  /**
   * Newest commit on the first-parent chain from `ref` whose blob at `path`
   * differs from its parent's (added, changed or deleted there) — the shape of
   * `git log -1 <ref> -- <path>` on a linear history. Undefined when `ref` does
   * not resolve or the path never changed along the chain.
   */
  lastCommitForPath(ref: string, path: string): string | undefined {
    let cur = this.resolve(ref);
    while (cur !== undefined) {
      const commit: StoredCommit = this.commits.get(cur)!;
      const parent = commit.parents[0];
      const mine = this.blobAt(cur, path);
      const theirs = parent === undefined ? undefined : this.blobAt(parent, path);
      if (mine !== theirs) return cur;
      cur = parent;
    }
    return undefined;
  }

  /** Moves `branch` to `next` only when it still points at `expected` (undefined = absent). */
  compareAndSetRef(branch: string, expected: string | undefined, next: string): boolean {
    if (this.refs.get(branch) !== expected) return false;
    this.refs.set(branch, next);
    return true;
  }

  /**
   * Test-side direct commit ("device B"): applies `files` and `deletes` on top
   * of the branch head (or an empty tree) and moves the branch. Returns the sha.
   */
  commitFiles(
    branch: string,
    files: Record<string, FileContent>,
    message: string,
    deletes: string[] = [],
  ): string {
    const parent = this.refs.get(branch);
    const flat = parent === undefined ? new Map<string, string>() : this.filesAt(parent);
    for (const [path, content] of Object.entries(files)) flat.set(path, this.putBlob(content));
    for (const path of deletes) flat.delete(path);
    const sha = this.writeCommit({
      treeSha: this.writeTree(flat),
      parents: parent === undefined ? [] : [parent],
      message,
    });
    this.refs.set(branch, sha);
    return sha;
  }
}
