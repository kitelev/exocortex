/**
 * The process of a profile generation runs under `sandbox-exec` (requirement
 * d8949e7d). The profile is an allow-list on the file system: nothing may be
 * read or written unless allowed — the system trees and the node and CLI
 * installation may be read, the generation directory read and written. The
 * server's sensitive paths (the copies directory, every source, the auth
 * state, the legacy vault, the store) are denied again after the installation,
 * so an installation inside one of them cannot reopen it; outbound network
 * (unix sockets included — the sockets of other generations) and executing any
 * binary but node are denied. In `sandbox-exec` profiles the last matching rule
 * wins, so each allow follows the deny it narrows.
 */
import { spawn, type ChildProcess } from "child_process";
import { existsSync, realpathSync } from "fs";
import { dirname } from "path";
import { checkSandboxPath, within } from "./profileConfig.js";

/** The `sandbox-exec` binary of macOS. */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * System trees a profile process may read: libraries, the dyld cache, `/etc`,
 * time zones, devices. User data lives in none of them.
 */
export const SYSTEM_READ_TREES: readonly string[] = ["/System", "/usr", "/bin", "/sbin", "/private/etc", "/private/var/db/timezone", "/dev"];
/** Symbolic links at the root a path lookup reads (`/etc` → `/private/etc`, …). */
const ROOT_LINKS: readonly string[] = ["/etc", "/var", "/tmp"];
/** Devices a process writes to without user data. */
const WRITABLE_DEVICES: readonly string[] = ["/dev/null", "/dev/zero", "/dev/dtracehelper", "/dev/random", "/dev/urandom"];

export interface SandboxPaths {
  /** The generation directory: the copy, its home, temporary directory and socket. */
  generation: string;
  /** Read-only trees: the node and CLI installation. */
  readOnly: string[];
  /** Server paths denied after the installation: copies, sources, auth state, legacy vault, store, profiles file. */
  denied: string[];
  /** The real path of the node executable: the only binary the process may execute. */
  node: string;
}

/** Every proper ancestor of an absolute path, `/` first. */
function ancestors(path: string): string[] {
  const out: string[] = [];
  let current = dirname(path);
  while (true) {
    out.unshift(current);
    if (current === "/") break;
    current = dirname(current);
  }
  return out;
}

const literal = (path: string): string => `"${path}"`;

/** The `sandbox-exec` profile of one generation's process. */
export function sandboxProfile(paths: SandboxPaths): string {
  if (paths.readOnly.length === 0) throw new Error("a sandbox profile needs the installation to read");
  for (const path of [paths.generation, paths.node, ...paths.readOnly, ...paths.denied]) checkSandboxPath(path, "a sandbox path");
  const metadata = new Set<string>();
  for (const path of [paths.generation, ...paths.readOnly]) for (const ancestor of ancestors(path)) metadata.add(ancestor);
  const subpaths = (list: readonly string[]): string => list.map((p) => `(subpath ${literal(p)})`).join(" ");
  const literals = (list: Iterable<string>): string => [...list].map((p) => `(literal ${literal(p)})`).join(" ");
  const lines = [
    "(version 1)",
    "(allow default)",
    // Nothing on the file system unless allowed below.
    "(deny file-read* file-write*)",
    `(allow file-read* (literal "/") ${subpaths(SYSTEM_READ_TREES)} ${literals(ROOT_LINKS)})`,
    // Path lookups stat the ancestors of what is allowed; their listing stays denied.
    `(allow file-read-metadata ${literals(metadata)})`,
    `(allow file-read* ${subpaths(paths.readOnly)})`,
  ];
  if (paths.denied.length > 0) lines.push(`(deny file-read* file-write* ${subpaths(paths.denied)})`);
  lines.push(
    `(allow file-read* file-write* (subpath ${literal(paths.generation)}))`,
    `(allow file-write* ${literals(WRITABLE_DEVICES)})`,
    // Nothing written into the generation is loaded as code.
    `(deny file-map-executable (subpath ${literal(paths.generation)}))`,
    // No outbound connection at all: other generations' sockets, TCP, launchd's sockets.
    "(deny network-outbound)",
    "(deny process-exec*)",
    `(allow process-exec (literal ${literal(paths.node)}))`,
    "(deny process-info* (target others))",
  );
  return lines.join("\n");
}

/**
 * Refuse an installation the sandbox cannot keep apart from the server's
 * paths: one that holds the home directory or a denied path (allowing it would
 * reopen them), or lies inside a denied path (denying that path would lock the
 * process out of its own code).
 */
export function checkReadOnly(readOnly: readonly string[], denied: readonly string[], home: string): void {
  for (const ro of readOnly) {
    if (within(home, ro)) throw new Error(`the installation ${ro} holds the home directory ${home}; a profile process would read it`);
    for (const path of denied) {
      if (within(path, ro)) throw new Error(`the installation ${ro} holds ${path}; a profile process would read it`);
      if (within(ro, path)) throw new Error(`the installation ${ro} lies inside ${path}, which a profile process may not read`);
    }
  }
}

/** What is needed to start the process of a generation. */
export interface LaunchSpec {
  profile: string;
  generation: string;
  vault: string;
  socket: string;
  home: string;
  tmp: string;
}

/** Starts the process of a generation; its stdin is the pipe whose end stops it (its first line is the generation's secret). */
export interface ProfileLauncher {
  readonly sandboxed: boolean;
  launch(spec: LaunchSpec): ChildProcess;
}

/** The argv of `exocortex mcp --profile-process` for a generation. */
export function profileProcessArgs(entry: string, spec: LaunchSpec, callTimeoutSeconds: number): string[] {
  return [entry, "mcp", "--profile-process", "--socket", spec.socket, "--vault", spec.vault, "--profile-name", spec.profile, "--call-timeout", String(callTimeoutSeconds)];
}

function environment(spec: LaunchSpec): NodeJS.ProcessEnv {
  // Nothing of the server's environment leaks into the profile process: no token, no store root, no SERVICE switch.
  return { HOME: spec.home, TMPDIR: spec.tmp, PATH: "/usr/bin:/bin" };
}

/** The real path of the CLI package the entry belongs to (`<package>/dist/index.js` → `<package>`). */
export function cliPackageDir(entry: string): string {
  return dirname(dirname(realpathSync.native(entry)));
}

/** The real path of the node installation (`<prefix>/bin/node` → `<prefix>`). */
export function nodePrefix(execPath: string = process.execPath): string {
  return dirname(dirname(realpathSync.native(execPath)));
}

/** The server paths a profile process must not reach, and the server's home. */
export interface SandboxGuard {
  denied: string[];
  home: string;
}

/** The production launcher: the process runs under `sandbox-exec` (macOS only). */
export function sandboxLauncher(entry: string, callTimeoutSeconds: number, guard: SandboxGuard, execPath: string = process.execPath): ProfileLauncher {
  if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) {
    throw new Error(`--profiles needs ${SANDBOX_EXEC} (macOS): a profile process never runs without the sandbox`);
  }
  const node = realpathSync.native(execPath);
  const readOnly = [nodePrefix(execPath), cliPackageDir(entry)];
  checkReadOnly(readOnly, guard.denied, guard.home);
  return {
    sandboxed: true,
    launch(spec) {
      const profile = sandboxProfile({ generation: spec.generation, readOnly, denied: guard.denied, node });
      return spawn(SANDBOX_EXEC, ["-p", profile, node, ...profileProcessArgs(realpathSync.native(entry), spec, callTimeoutSeconds)], {
        cwd: spec.generation,
        env: environment(spec),
        stdio: ["pipe", "pipe", "pipe"],
      });
    },
  };
}

/**
 * A launcher WITHOUT the sandbox — a test seam for platforms without
 * `sandbox-exec` (the CI runs on Linux). Production never builds it: no command
 * line option reaches it.
 */
export function unsandboxedLauncherForTests(entry: string, callTimeoutSeconds: number, execPath: string = process.execPath): ProfileLauncher {
  return {
    sandboxed: false,
    launch(spec) {
      return spawn(execPath, profileProcessArgs(entry, spec, callTimeoutSeconds), {
        cwd: spec.generation,
        env: environment(spec),
        stdio: ["pipe", "pipe", "pipe"],
      });
    },
  };
}
