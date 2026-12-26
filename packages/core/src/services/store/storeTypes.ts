/**
 * The device store of asset-space revisions (RFC daa1988f Ф1, req 842520ce).
 *
 * One store per device, one root per AUDIENCE (personal, work, shared with a
 * partner, public) so a revision of one audience never becomes visible to a
 * vault of another. A revision is addressed by `host/owner/repo@<full sha>` —
 * the host keeps two hostings with equal `owner/repo` apart (RFC abf58840).
 *
 * Layout under `<store>/<audience>/`:
 *
 *   revs/<host>/<owner>/<repo>/<sha>/       — the revision tree, files read-only
 *   revs/<host>/<owner>/<repo>/<sha>.json   — its manifest, written LAST
 *
 * The manifest is the commit marker: a tree without a manifest is an
 * interrupted build and is invisible to every reader. The format — one
 * directory tree per revision, materialised by a single copy-on-write clone
 * of the whole tree — is the result of the Ф1 format spike (15.12.2026): Node
 * offers no per-file clone on macOS (`COPYFILE_FICLONE` copies the bytes), so
 * content-addressed blobs would lose the clone, while `cp -Rc` of a tree takes
 * about a second for 6 281 files and almost no disk.
 *
 * Platform-free: every file-system call goes through {@link StoreFsPort}.
 */

import { GITHUB_HOST } from "../sync/spaceSpecCore";

/** Address of one stored revision. */
export interface RevisionKey {
  /** Lower-cased host of the repository (`github.com`, a GitLab host). */
  host: string;
  owner: string;
  repo: string;
  /** Full 40-character lower-case commit sha — never an abbreviation. */
  sha: string;
}

/** One file of a stored revision. */
export interface ManifestFile {
  /** Tree-relative path, forward slashes. */
  path: string;
  /** Git blob sha of the stored bytes. */
  blobSha: string;
  /** Byte size of the stored bytes. */
  size: number;
}

/** How a revision entered the store. */
export type RevisionSource = "archive" | "vault";

/** The manifest of one stored revision (`<sha>.json`). */
export interface RevisionManifest {
  version: 1;
  host: string;
  owner: string;
  repo: string;
  sha: string;
  /** Tree id of the commit as the remote reports it ("" when unknown). */
  treeId: string;
  /**
   * `true` — the tree is the whole archive of the commit. `false` — only the
   * synced files were checked against the remote (a revision stored from a
   * vault folder after a pull); the other files are as they were on disk.
   */
  complete: boolean;
  source: RevisionSource;
  /** ISO time the revision was stored. */
  storedAt: string;
  /** Every stored file, sorted by path. */
  files: ManifestFile[];
}

/** One directory entry as the store sees it. */
export interface StoreDirEntry {
  name: string;
  kind: "file" | "dir" | "other";
  /** Byte size of a file entry. */
  size?: number;
}

/**
 * Platform file-system port of the store. Paths are absolute and opaque to
 * the store, which only joins them through {@link StoreFsPort.join}.
 */
export interface StoreFsPort {
  join(...parts: string[]): string;
  dirname(p: string): string;
  exists(p: string): Promise<boolean>;
  /** Text content, or `null` when the file does not exist. */
  readText(p: string): Promise<string | null>;
  /** Write through a temp file + rename, creating parent directories. */
  writeTextAtomic(p: string, text: string): Promise<void>;
  readBytes(p: string): Promise<Uint8Array>;
  /** Write a file, creating parent directories; replaces an existing file. */
  writeBytes(p: string, bytes: Uint8Array): Promise<void>;
  /** Entries of a directory; `[]` when it does not exist. */
  list(dir: string): Promise<StoreDirEntry[]>;
  mkdirp(dir: string): Promise<void>;
  /** Remove a file or a tree (recursive, no error when absent). */
  remove(p: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /**
   * Copy the tree `src` to `dst` (which must not exist; its parent must):
   * a copy-on-write clone where the volume supports it, otherwise a byte
   * copy. `cloned` says the clone tool was used — it may itself have
   * copied bytes where the volume cannot clone. The source must be a real
   * directory (not a symbolic link).
   */
  cloneTree(src: string, dst: string): Promise<{ cloned: boolean }>;
  /** Make every regular file under `dir` read-only or owner-writable. */
  setFilesWritable(dir: string, writable: boolean): Promise<void>;
  /** A short random suffix for temp names. */
  randomSuffix(): string;
  /**
   * Create `p` holding `text` only when it does not exist yet — whole or not
   * at all (the store registry's lock, req 842520ce). `false` when the file
   * already exists. Parent directories are created.
   */
  createExclusive(p: string, text: string): Promise<boolean>;
}

/** Injected SHA-1 over raw bytes, lower-case hex (blob sha computation). */
export type StoreSha1 = (bytes: Uint8Array) => Promise<string>;

/** Thrown when a revision is required but the store does not hold it. */
export class StoreMissError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreMissError";
  }
}

/** Thrown when a write to the store cannot be verified. */
export class StoreWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreWriteError";
  }
}

/**
 * RFC daa1988f Ч2 (requirement 41822a31) — a stored tree does not match its
 * manifest: a file is missing, extra, of another size or content, or an entry
 * is not a regular file (a link). Nothing read from it may be written.
 */
export class StoreCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreCorruptError";
  }
}

/**
 * RFC daa1988f Ч2 — a revision held incomplete was not replaced with the
 * complete one because another live process is reading it. A mount takes the
 * archive without storing it instead; `store fetch` asks for a retry.
 */
export class StoreRevisionBusyError extends StoreWriteError {
  constructor(message: string) {
    super(message);
    this.name = "StoreRevisionBusyError";
  }
}

const FULL_SHA = /^[0-9a-f]{40}$/;
const NAME = /^[A-Za-z0-9_.-]+$/;
const HOST =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/;
const AUDIENCE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Default host of a key whose repository carries none. */
export const DEFAULT_STORE_HOST = GITHUB_HOST;

/** True when `sha` is a full 40-character lower-case commit sha. */
export function isFullSha(sha: string): boolean {
  return FULL_SHA.test(sha);
}

/** Validate an audience name (`personal`, `work`, …). */
/**
 * Names of the store root that are not audiences: `snapshots` holds the
 * plugin's desktop recovery copies (req 76106713) — an audience of that name
 * would mix revisions into them.
 */
export const RESERVED_STORE_NAMES: ReadonlySet<string> = new Set(["snapshots"]);

export function assertAudience(audience: string): void {
  if (!AUDIENCE.test(audience)) {
    throw new Error(
      `store: invalid audience "${audience}" — lower-case letters, digits and dashes, starting with a letter or a digit`,
    );
  }
  if (RESERVED_STORE_NAMES.has(audience)) {
    throw new Error(
      `store: "${audience}" is reserved in the store root and cannot be an audience`,
    );
  }
}

/** Validate a revision key; a bad segment could escape the store root. */
export function assertRevisionKey(key: RevisionKey): void {
  if (!HOST.test(key.host))
    throw new Error(`store: invalid host "${key.host}"`);
  for (const [field, v] of [
    ["owner", key.owner],
    ["repo", key.repo],
  ] as const) {
    if (!NAME.test(v) || v === "." || v === "..") {
      throw new Error(`store: invalid ${field} "${v}"`);
    }
  }
  if (!isFullSha(key.sha)) {
    throw new Error(
      `store: "${key.sha}" is not a full commit sha — a revision is never keyed by an abbreviation`,
    );
  }
}

/** `host/owner/repo@sha` — the printable form of a key. */
export function formatRevisionKey(key: RevisionKey): string {
  return `${key.host}/${key.owner}/${key.repo}@${key.sha}`;
}

/** Inverse of {@link formatRevisionKey}; `null` for anything else. */
export function parseRevisionKey(text: string): RevisionKey | null {
  const at = text.lastIndexOf("@");
  if (at < 0) return null;
  const parts = text.slice(0, at).split("/");
  if (parts.length !== 3) return null;
  const key = {
    host: parts[0],
    owner: parts[1],
    repo: parts[2],
    sha: text.slice(at + 1),
  };
  try {
    assertRevisionKey(key);
  } catch {
    return null;
  }
  return key;
}

function isManifestFile(v: unknown): v is ManifestFile {
  if (v === null || typeof v !== "object") return false;
  const f = v as Record<string, unknown>;
  return (
    typeof f.path === "string" &&
    f.path.length > 0 &&
    typeof f.blobSha === "string" &&
    typeof f.size === "number"
  );
}

/** Parse a manifest; `null` when the text is not one (a torn or foreign file). */
export function parseRevisionManifest(
  text: string | null,
): RevisionManifest | null {
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (
    m.version !== 1 ||
    typeof m.host !== "string" ||
    typeof m.owner !== "string" ||
    typeof m.repo !== "string" ||
    typeof m.sha !== "string" ||
    typeof m.treeId !== "string" ||
    typeof m.complete !== "boolean" ||
    (m.source !== "archive" && m.source !== "vault") ||
    typeof m.storedAt !== "string" ||
    !Array.isArray(m.files) ||
    !m.files.every(isManifestFile)
  ) {
    return null;
  }
  return raw as RevisionManifest;
}
