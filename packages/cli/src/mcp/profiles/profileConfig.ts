/**
 * The profiles file of `exocortex mcp --http --profiles <file>` (requirement
 * d8949e7d): which profiles of the access policy are served by a process of
 * their own, from which `exo__Profile` and which source vault, where their
 * copies live, and the idle time N and maximum age M of a copy.
 *
 * Like access.json it is the administrator's own file outside any vault, read
 * once at start and validated strictly: anything unexpected stops the start.
 */
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "fs";
import { dirname, isAbsolute, join, normalize, sep } from "path";
import { POLICY_NAME, isPlainObject, repeatedKey } from "../oauth/accessPolicy.js";

/** The only version of the format. */
export const PROFILES_FILE_VERSION = 1;
/** Bounds of the idle time N and the maximum age M, in minutes. */
export const IDLE_MINUTES_RANGE = [1, 1440] as const;
export const MAX_AGE_MINUTES_RANGE = [2, 1440] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A profile served by a process of its own. */
export interface ServedProfile {
  name: string;
  /** uid of the `exo__Profile` whose effective set the copy holds. */
  exoProfile: string;
  /** Absolute path of the source vault (a vault of the server's store). */
  source: string;
}

export interface ProfilesConfig {
  /** Absolute path of the directory of the copies. */
  copies: string;
  /** Idle time N, in milliseconds. */
  idleMs: number;
  /** Maximum age M, in milliseconds. */
  maxAgeMs: number;
  profiles: Map<string, ServedProfile>;
}

/** A profiles file the server refuses to use. */
export class ProfilesConfigError extends Error {
  constructor(message: string) {
    super(`the profiles file is refused: ${message}`);
    this.name = "ProfilesConfigError";
  }
}

function onlyKeys(value: Record<string, unknown>, allowed: string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ProfilesConfigError(`unknown key "${key}" in ${where}`);
  }
  for (const key of allowed) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) throw new ProfilesConfigError(`${where} has no "${key}"`);
  }
}

/**
 * A path the sandbox profile can name: absolute, without a quote, a backslash or
 * a control character (it is written into a `sandbox-exec` string literal).
 */
export function checkSandboxPath(path: string, what: string): void {
  const problem = sandboxPathProblem(path, what);
  if (problem !== null) throw new ProfilesConfigError(problem);
}

/** Why `path` cannot be written into a sandbox profile, or `null`. */
export function sandboxPathProblem(path: string, what: string): string | null {
  if (!isAbsolute(path)) return `${what} must be an absolute path`;
  // One spelling per path: no ".", "..", doubled or trailing "/", and not the data volume through the /System firmlink.
  if (normalize(path) !== path || (path.length > 1 && path.endsWith("/"))) return `${what} ${path} is not in normal form`;
  if (path === "/System/Volumes/Data" || path.startsWith("/System/Volumes/Data/")) return `${what} ${path} names the data volume through the /System firmlink; use the path without it`;
  // eslint-disable-next-line no-control-regex
  if (/["\\\u0000-\u001f\u007f]/.test(path)) return `${what} holds a quote, a backslash or a control character`;
  return null;
}

function minutes(value: unknown, range: readonly [number, number], key: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < range[0] || value > range[1]) {
    throw new ProfilesConfigError(`${key} must be an integer number of minutes from ${range[0]} to ${range[1]}`);
  }
  return value * 60_000;
}

/** Parse and validate the text of the profiles file; throws {@link ProfilesConfigError}. */
export function parseProfilesConfig(text: string): ProfilesConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ProfilesConfigError(`it is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!isPlainObject(raw)) throw new ProfilesConfigError("it is not a JSON object");
  const repeated = repeatedKey(text);
  if (repeated !== undefined) throw new ProfilesConfigError(`the key ${JSON.stringify(repeated)} appears twice in one object`);
  onlyKeys(raw, ["version", "copies", "idleMinutes", "maxAgeMinutes", "profiles"], "the file");
  if (raw.version !== PROFILES_FILE_VERSION) throw new ProfilesConfigError(`version must be ${PROFILES_FILE_VERSION}`);
  if (typeof raw.copies !== "string") throw new ProfilesConfigError("copies must be a path");
  checkSandboxPath(raw.copies, "copies");
  const idleMs = minutes(raw.idleMinutes, IDLE_MINUTES_RANGE, "idleMinutes");
  const maxAgeMs = minutes(raw.maxAgeMinutes, MAX_AGE_MINUTES_RANGE, "maxAgeMinutes");
  if (!isPlainObject(raw.profiles)) throw new ProfilesConfigError("profiles must be an object");
  const profiles = new Map<string, ServedProfile>();
  for (const [name, value] of Object.entries(raw.profiles)) {
    if (!POLICY_NAME.test(name)) throw new ProfilesConfigError(`profile name "${name}" must be 1-32 lower-case letters, digits and -`);
    if (!isPlainObject(value)) throw new ProfilesConfigError(`profile "${name}" must be an object`);
    onlyKeys(value, ["exoProfile", "source"], `profile "${name}"`);
    if (typeof value.exoProfile !== "string" || !UUID.test(value.exoProfile)) {
      throw new ProfilesConfigError(`profile "${name}": exoProfile must be a lower-case uid`);
    }
    if (typeof value.source !== "string") throw new ProfilesConfigError(`profile "${name}": source must be a path`);
    checkSandboxPath(value.source, `profile "${name}": source`);
    profiles.set(name, { name, exoProfile: value.exoProfile, source: value.source });
  }
  if (profiles.size === 0) throw new ProfilesConfigError("profiles is empty");
  return { copies: raw.copies, idleMs, maxAgeMs, profiles };
}

/**
 * Read the profiles file: not through a symbolic link, a regular file, not
 * writable by group or others, of this user (the checks of access.json).
 */
export function readProfilesConfig(file: string): ProfilesConfig {
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new ProfilesConfigError("it is a symbolic link");
    if (code === "ENOENT") throw new ProfilesConfigError(`${file} does not exist`);
    throw error;
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new ProfilesConfigError("it is not a regular file");
    if ((stat.mode & 0o022) !== 0) throw new ProfilesConfigError("it is writable by group or others");
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new ProfilesConfigError("it belongs to another user");
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  return parseProfilesConfig(text);
}

/** The file that marks a directory as the copies directory of this server: a directory without it is never swept. */
export const COPIES_MARKER = ".exocortex-profile-copies";

/** Whether `inner` is `outer` or lies inside it (both real paths). */
export function within(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

/**
 * Check the sources and make the copies directory: every source a directory
 * (its real path, with no quote, backslash or control character), the copies
 * directory created owner-only when missing, refused when it is reached through
 * a symbolic link, open to group or others or of another user, and neither
 * inside a source nor holding one. The copies directory carries a marker file;
 * an existing directory that holds entries but no marker is refused — it is
 * not one this server made, and the start would remove what it holds. Returns
 * the real paths.
 */
export function prepareCopies(config: ProfilesConfig, others: ReadonlyArray<readonly [string, string]> = []): { copies: string; sources: Map<string, string> } {
  const sources = new Map<string, string>();
  for (const profile of config.profiles.values()) {
    let real: string;
    try {
      // The native real path: the case of every component as on disk, so comparisons and the sandbox agree.
      real = realpathSync.native(profile.source);
    } catch {
      throw new ProfilesConfigError(`profile "${profile.name}": source ${profile.source} does not exist`);
    }
    if (!statSync(real).isDirectory()) throw new ProfilesConfigError(`profile "${profile.name}": source ${profile.source} is not a directory`);
    checkSandboxPath(real, `profile "${profile.name}": source`);
    sources.set(profile.name, real);
  }
  // Overlaps are refused before anything is created: the configured path must be its own real path (checked below).
  for (const [name, source] of sources) {
    if (within(config.copies, source)) throw new ProfilesConfigError(`copies ${config.copies} lies inside the source of profile "${name}"`);
    if (within(source, config.copies)) throw new ProfilesConfigError(`the source of profile "${name}" lies inside copies ${config.copies}`);
  }
  for (const [what, path] of others) {
    // Inside the legacy vault the copies would be served to legacy tokens; inside the auth state or the store they
    // would mix with their files.
    if (within(config.copies, path) || within(path, config.copies)) throw new ProfilesConfigError(`copies ${config.copies} and ${what} ${path} overlap`);
  }
  let stats;
  try {
    stats = lstatSync(config.copies);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Nothing is created through a link: the nearest existing ancestor must be its own real path.
    let ancestor = dirname(config.copies);
    for (;;) {
      try {
        if (realpathSync.native(ancestor) !== ancestor) throw new ProfilesConfigError(`copies ${config.copies} is not its own real path: a symbolic link or another case on its path (${ancestor})`);
        break;
      } catch (inner) {
        if ((inner as NodeJS.ErrnoException).code !== "ENOENT") throw inner;
        ancestor = dirname(ancestor);
      }
    }
    mkdirSync(config.copies, { recursive: true, mode: 0o700 });
    chmodSync(config.copies, 0o700);
    stats = lstatSync(config.copies);
  }
  if (stats.isSymbolicLink()) throw new ProfilesConfigError(`copies ${config.copies} is a symbolic link`);
  if (!stats.isDirectory()) throw new ProfilesConfigError(`copies ${config.copies} is not a directory`);
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) throw new ProfilesConfigError(`copies ${config.copies} belongs to another user`);
  if ((stats.mode & 0o077) !== 0) throw new ProfilesConfigError(`copies ${config.copies} is open to group or others; run chmod 700 on it`);
  const copies = realpathSync.native(config.copies);
  // Reached through a symbolic link anywhere on its path (or written in another case): refused, not followed.
  if (copies !== config.copies) throw new ProfilesConfigError(`copies ${config.copies} is not its own real path (${copies}): a symbolic link or another case on its path`);
  checkSandboxPath(copies, "copies");
  for (const name of config.profiles.keys()) {
    // A generation's socket: <copies>/<profile>/<generation id, at most 16 characters>/s.sock — a unix socket path holds at most 103 bytes.
    const longest = join(copies, name, "g".padEnd(16, "x"), "s.sock");
    if (Buffer.byteLength(longest) > 103) throw new ProfilesConfigError(`copies ${copies} is too long for the socket of profile "${name}" (${Buffer.byteLength(longest)} of 103 bytes)`);
  }
  // No check-then-write on the marker's path: the listing decides, and the marker is created exclusively ("wx").
  const entries = readdirSync(copies);
  if (!entries.includes(COPIES_MARKER)) {
    if (entries.length > 0) {
      throw new ProfilesConfigError(`copies ${copies} holds entries but no ${COPIES_MARKER}: it is not a copies directory of this server, and its start would remove them`);
    }
    try {
      writeFileSync(join(copies, COPIES_MARKER), "the copies directory of exocortex mcp --profiles: the generations in it are removed at start\n", { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return { copies, sources };
}

/** The directory of the copies of one profile. */
export function profileDir(copies: string, profile: string): string {
  return join(copies, profile);
}
