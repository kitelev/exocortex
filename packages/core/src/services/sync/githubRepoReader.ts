/**
 * Read-side GitHub Git Data API helpers (ExoSync A1).
 *
 * Reuses the SAME injected `RestCommitTransport` contract as the existing
 * write primitive `restCreateCommit` (D3) — transport throws on any non-2xx,
 * only `json` is consumed. No new port is introduced (D3: no SyncTransport
 * abstraction for MVP).
 */

import type { RestCommitTransport } from "../../infrastructure/github/restCommit";
import { base64ToBytes, base64ToUtf8 } from "../../utilities/base64";

export interface RemoteTreeEntry {
  path: string;
  blobSha: string;
  /** Blob size in bytes, when GitHub reports it (file-mode size cap). */
  size?: number;
}

export interface RemoteCommitInfo {
  sha: string;
  treeSha: string;
  parents: string[];
}

const DEFAULT_BASE_URL = "https://api.github.com";

function api(baseURL: string | undefined): string {
  return (baseURL ?? DEFAULT_BASE_URL).replace(/\/$/, "");
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object"
    ? (v as Record<string, unknown>)
    : undefined;
}

function readString(obj: unknown, key: string): string | undefined {
  const rec = asRecord(obj);
  const v = rec?.[key];
  return typeof v === "string" ? v : undefined;
}

/** GET git/refs/heads/{branch} → current head commit SHA. */
export async function getHeadSha(
  transport: RestCommitTransport,
  owner: string,
  repo: string,
  branch: string,
  baseURL?: string,
): Promise<string> {
  const resp = await transport({
    method: "GET",
    url: `${api(baseURL)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/${encodeURIComponent(branch)}`,
  });
  const sha = readString(asRecord(resp?.json)?.object, "sha");
  if (typeof sha !== "string" || sha.length === 0) {
    throw new Error(`ExoSync: missing object.sha for ref heads/${branch}`);
  }
  return sha;
}

/** GET git/commits/{sha} → tree SHA + parents (race check + D22 validation). */
export async function getCommitInfo(
  transport: RestCommitTransport,
  owner: string,
  repo: string,
  commitSha: string,
  baseURL?: string,
): Promise<RemoteCommitInfo> {
  const resp = await transport({
    method: "GET",
    url: `${api(baseURL)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${encodeURIComponent(commitSha)}`,
  });
  const json = asRecord(resp?.json);
  const sha = readString(json, "sha");
  const treeSha = readString(json?.tree, "sha");
  if (!sha || !treeSha) {
    throw new Error(`ExoSync: malformed commit response for ${commitSha}`);
  }
  const parentsRaw = json?.parents;
  const parents: string[] = Array.isArray(parentsRaw)
    ? parentsRaw
        .map((p) => readString(p, "sha"))
        .filter((s): s is string => typeof s === "string")
    : [];
  return { sha, treeSha, parents };
}

/**
 * The canonical git empty tree.
 *
 * A branch head may legitimately reference it — the repo exists and the branch
 * resolves, there is simply nothing committed yet. GitHub nevertheless answers
 * **404** for `GET git/trees/<this sha>` even when the repo is reachable and
 * the PAT allowlists it: the 404 is a property of the REQUEST, not of
 * reachability. Callers that classify 404 as "repo unreachable" would report a
 * healthy empty repo as an error (req 029c90ee).
 */
export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Broken listings one {@link getTree} call tolerates before giving up. */
const MAX_BROKEN_LISTINGS = 4;

/**
 * GET git/trees/{treeSha}?recursive=1 → blob entries (path + sha).
 *
 * Fails LOUD on `truncated: true` (GitHub truncates past ~100k entries /
 * 7 MB) — a truncated tree would produce wrong diffs and phantom deletes, so
 * the caller must skip the repo with a warning instead.
 *
 * Short-circuits {@link EMPTY_TREE_SHA}: an empty tree contains zero blobs by
 * definition, so the answer is known without a round trip — and without
 * inheriting GitHub's 404 for that SHA.
 *
 * ems__Bug d14bb852 / ff2a15b7 — a large listing that breaks in transit (the
 * peer cancels the stream, or the request deadline fires mid-body) is re-read
 * directory by directory: one plain listing of the tree plus one recursive
 * listing per subdirectory. Splitting shrinks the answers of a tree that has
 * several directories; for a single-directory tree it amounts to a retry.
 * After {@link MAX_BROKEN_LISTINGS} broken listings the read gives up, so a
 * network that keeps breaking costs minutes, not one deadline per directory.
 * ONLY a transport failure takes this path: an HTTP status, a truncated or a
 * malformed answer and a corrupt local cache entry stay loud, as before.
 */
export async function getTree(
  transport: RestCommitTransport,
  owner: string,
  repo: string,
  treeSha: string,
  baseURL?: string,
): Promise<RemoteTreeEntry[]> {
  return readTree(transport, owner, repo, treeSha, baseURL, { broken: 0 });
}

async function readTree(
  transport: RestCommitTransport,
  owner: string,
  repo: string,
  treeSha: string,
  baseURL: string | undefined,
  tally: { broken: number },
): Promise<RemoteTreeEntry[]> {
  if (treeSha === EMPTY_TREE_SHA) return [];
  const url = `${api(baseURL)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(treeSha)}`;
  let items: unknown[];
  try {
    items = await readTreeItems(transport, `${url}?recursive=1`, treeSha);
  } catch (err) {
    if (!isTransportFailure(err)) throw err;
    if (++tally.broken > MAX_BROKEN_LISTINGS) throw err;
    const entries: RemoteTreeEntry[] = [];
    for (const item of await readTreeItems(transport, url, treeSha)) {
      const rec = asRecord(item);
      if (rec?.type !== "tree") {
        entries.push(...toBlobEntries([item]));
        continue;
      }
      const dir = readString(rec, "path");
      const dirSha = readString(rec, "sha");
      // A directory that cannot be read would drop its files from the listing,
      // and the engine reads a missing file as a remote deletion.
      if (!dir || !dirSha) {
        throw new Error(`ExoSync: malformed tree response for ${treeSha}`);
      }
      for (const e of await readTree(transport, owner, repo, dirSha, baseURL, tally)) {
        entries.push({ ...e, path: `${dir}/${e.path}` });
      }
    }
    return entries;
  }
  return toBlobEntries(items);
}

/**
 * The request never produced a complete answer — as opposed to an HTTP status
 * (`GitHub request GET … → HTTP 404: …`). Both transports (CLI `fetch`, plugin
 * `requestUrl`) report it with this prefix.
 */
function isTransportFailure(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith("GitHub request failed: ");
}

async function readTreeItems(
  transport: RestCommitTransport,
  url: string,
  treeSha: string,
): Promise<unknown[]> {
  const resp = await transport({ method: "GET", url });
  const json = asRecord(resp?.json);
  if (json?.truncated === true) {
    throw new Error(
      `ExoSync: tree ${treeSha} is truncated by GitHub (repo too large for recursive listing) — refusing to diff`,
    );
  }
  const treeRaw = json?.tree;
  if (!Array.isArray(treeRaw)) {
    throw new Error(`ExoSync: malformed tree response for ${treeSha}`);
  }
  return treeRaw as unknown[];
}

function toBlobEntries(items: readonly unknown[]): RemoteTreeEntry[] {
  const entries: RemoteTreeEntry[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    if (rec?.type !== "blob") continue;
    const path = readString(rec, "path");
    const blobSha = readString(rec, "sha");
    const size = typeof rec.size === "number" ? rec.size : undefined;
    if (path && blobSha) {
      entries.push({ path, blobSha, ...(size !== undefined ? { size } : {}) });
    }
  }
  return entries;
}

/** `a/b c.md` → `a/b%20c.md`: every segment encoded, separators kept. */
function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/**
 * GET commits?sha={head}&path={path}&per_page={limit} → SHAs of the commits
 * on `head`'s history that touched `path`, newest first (GitHub's history
 * simplification by path). Only the first page is read — callers bound the
 * walk by `limit` (max 100 per GitHub).
 */
export async function listPathCommitShas(
  transport: RestCommitTransport,
  owner: string,
  repo: string,
  path: string,
  head: string,
  limit: number,
  baseURL?: string,
): Promise<string[]> {
  const resp = await transport({
    method: "GET",
    url: `${api(baseURL)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?sha=${encodeURIComponent(head)}&path=${encodeURIComponent(path)}&per_page=${limit}`,
  });
  const list = resp?.json;
  if (!Array.isArray(list)) {
    throw new Error(`ExoSync: malformed commit list for ${path}`);
  }
  return list
    .map((c) => readString(c, "sha"))
    .filter((s): s is string => typeof s === "string" && s.length > 0);
}

/**
 * GET contents/{path}?ref={ref} → the blob SHA of `path` at `ref`. Throws
 * (transport non-2xx) when the path does not exist at that ref — e.g. the
 * commit that deleted it.
 */
export async function getPathBlobShaAt(
  transport: RestCommitTransport,
  owner: string,
  repo: string,
  path: string,
  ref: string,
  baseURL?: string,
): Promise<string> {
  const resp = await transport({
    method: "GET",
    url: `${api(baseURL)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`,
  });
  const sha = readString(resp?.json, "sha");
  if (typeof sha !== "string" || sha.length === 0) {
    throw new Error(`ExoSync: malformed contents response for ${path}@${ref}`);
  }
  return sha;
}

/** GET git/blobs/{sha} → UTF-8 text content (base64-decoded). */
export async function getBlobText(
  transport: RestCommitTransport,
  owner: string,
  repo: string,
  blobSha: string,
  baseURL?: string,
): Promise<string> {
  const resp = await transport({
    method: "GET",
    url: `${api(baseURL)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(blobSha)}`,
  });
  const json = asRecord(resp?.json);
  const content = readString(json, "content");
  if (typeof content !== "string") {
    throw new Error(`ExoSync: malformed blob response for ${blobSha}`);
  }
  const encoding = readString(json, "encoding");
  if (encoding === "utf-8") return content;
  // GitHub returns base64 with embedded newlines — the helper strips them.
  // Platform-neutral (no Buffer): this path is hot on every mobile sync
  // cycle and iOS WebKit has no Node globals (Issue #3486, MOBILE-003).
  return base64ToUtf8(content);
}

/**
 * GET git/blobs/{sha} → raw bytes (Phase C, binary attachments). The
 * UTF-8 decode in {@link getBlobText} silently corrupts binary content
 * (replacement characters) — opaque FileSpace blobs go through this
 * byte-exact path instead.
 */
export async function getBlobBytes(
  transport: RestCommitTransport,
  owner: string,
  repo: string,
  blobSha: string,
  baseURL?: string,
): Promise<Uint8Array> {
  const resp = await transport({
    method: "GET",
    url: `${api(baseURL)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(blobSha)}`,
  });
  const json = asRecord(resp?.json);
  const content = readString(json, "content");
  if (typeof content !== "string") {
    throw new Error(`ExoSync: malformed blob response for ${blobSha}`);
  }
  const encoding = readString(json, "encoding");
  if (encoding === "utf-8") {
    return new TextEncoder().encode(content);
  }
  return base64ToBytes(content);
}
