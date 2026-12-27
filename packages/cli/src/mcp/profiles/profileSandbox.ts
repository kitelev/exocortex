/**
 * The process of a profile generation runs under `sandbox-exec` (requirement
 * d8949e7d). The profile denies by default — every file, network, signal and
 * Mach-service operation it does not name is refused — and imports the system
 * base (`system.sb`: system libraries, the standard devices, the system agents
 * a process needs). On top of it the process may read the node executable and
 * the CLI installation, read and write the copy, home and temporary directory
 * of its generation (not the three directories themselves: they are neither
 * moved, removed, re-created nor re-moded), bind and accept its own socket
 * there, run node and nothing else, and signal itself and its children.
 * Mapping a file as code is denied for the generation and the installation
 * explicitly: the default deny does not cover mapping a file the process may
 * read. Open stay: inspecting other processes (their priority, whether a pid
 * exists); node loading JavaScript from its generation — the process reads its
 * copy by design; and, for native code should it ever run (only through an
 * exploit of the engine — no file can be mapped), reading the arguments and
 * environment of the account's processes: `system.sb` allows sysctl-read. The server's sensitive
 * paths (the copies directory, every source, the auth state, the legacy vault,
 * the store, the profiles file) are denied again after the installation, so an
 * installation inside one of them cannot reopen it. In `sandbox-exec` profiles
 * the last matching rule wins, so each allow follows the deny it narrows.
 */
import { spawn, type ChildProcess } from "child_process";
import { existsSync, realpathSync } from "fs";
import { dirname, join } from "path";
import { userInfo } from "os";
import { checkSandboxPath, within } from "./profileConfig.js";

/** The `sandbox-exec` binary of macOS. */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * The data volume seen through the `/System` firmlink: `system.sb` allows
 * reading `/System`, and the user's files are reachable under this prefix too.
 */
export const FIRMLINKED_DATA = "/System/Volumes/Data";

/** The layout of a generation directory: what the process may write, and its socket. */
export interface GenerationLayout {
  vault: string;
  home: string;
  tmp: string;
  socket: string;
}

/**
 * The generation directory itself is read-only for its process: it writes only
 * into the copy, its home and its temporary directory, and binds its socket —
 * so it cannot replace the socket by a link the router would follow.
 */
export function generationLayout(generation: string): GenerationLayout {
  return { vault: join(generation, "vault"), home: join(generation, "home"), tmp: join(generation, "tmp"), socket: join(generation, "s.sock") };
}

export interface SandboxPaths {
  /** The generation directory: the copy, its home, temporary directory and socket. */
  generation: string;
  /** Read-only paths: the node executable and the CLI installation. */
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
  const layout = generationLayout(paths.generation);
  const lines = [
    "(version 1)",
    "(deny default)",
    '(import "system.sb")',
    // system.sb allows /System; the user's files must not be read through the firmlink to the data volume.
    `(deny file-read* file-write* (subpath ${literal(FIRMLINKED_DATA)}))`,
    `(allow file-read* ${subpaths(paths.readOnly)})`,
  ];
  if (paths.denied.length > 0) lines.push(`(deny file-read* file-write* ${subpaths(paths.denied)})`);
  lines.push(
    // Path lookups (realpath of its own vault) stat every ancestor of what is allowed, the copies directory among
    // them: without this line they fail with EPERM. Measured: it works before or after the deny above alike —
    // its place is not what makes it work. Their listing stays denied.
    `(allow file-read-metadata ${literals(metadata)})`,
    // The generation directory read-only (its cwd); written: only the copy, its home and temporary directory.
    `(allow file-read* (literal ${literal(paths.generation)}))`,
    `(allow file-read* file-write* ${subpaths([layout.vault, layout.home, layout.tmp])})`,
    // Its own socket, bound by path: the path may only ever hold a socket node (never a link the router would
    // follow), and it is neither removed nor renamed; no outbound connection of any kind.
    `(allow network-bind network-inbound file-read-metadata (literal ${literal(layout.socket)}))`,
    `(allow file-write-create (require-all (literal ${literal(layout.socket)}) (vnode-type SOCKET)))`,
    "(allow process-fork)",
    `(allow process-exec (literal ${literal(paths.node)}))`,
    // Signalling itself needs no rule (measured: SIGUSR2 to its own pid reaches its handler without one).
    "(allow signal (target children))",
    // Reading a file allows mapping it as code under the default deny: nothing of the generation or the installation is.
    `(deny file-map-executable ${subpaths([paths.generation, ...paths.readOnly])})`,
    // The three directories themselves: not moved away, replaced by a link, removed, re-created or re-moded.
    `(deny file-write-unlink file-write-create file-write-mode file-write-owner ${literals([layout.vault, layout.home, layout.tmp])})`,
  );
  return lines.join("\n");
}

/** The home directories an installation must not hold: the server's and the account's (they differ when the service runs with a HOME of its own). */
export function protectedHomes(serverHome: string): string[] {
  return [serverHome, realpathSync.native(userInfo().homedir)];
}

/**
 * Refuse an installation the sandbox cannot keep apart from the server's
 * paths: one that holds the home directory or a denied path (allowing it would
 * reopen them), or lies inside a denied path (denying that path would lock the
 * process out of its own code).
 */
export function checkReadOnly(readOnly: readonly string[], denied: readonly string[], homes: readonly string[]): void {
  for (const ro of readOnly) {
    for (const home of homes) {
      if (within(home, ro)) throw new Error(`the installation ${ro} holds the home directory ${home}; a profile process would read it`);
    }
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
  const readOnly = [node, cliPackageDir(entry)];
  checkReadOnly(readOnly, guard.denied, protectedHomes(guard.home));
  return {
    sandboxed: true,
    launch(spec) {
      const profile = sandboxProfile({ generation: spec.generation, readOnly, denied: guard.denied, node });
      // A process group of its own, led by the profile process: its calls run in it, and the server kills the group.
      return spawn(SANDBOX_EXEC, ["-p", profile, node, ...profileProcessArgs(realpathSync.native(entry), spec, callTimeoutSeconds)], {
        cwd: spec.generation,
        env: environment(spec),
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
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
        detached: true,
      });
    },
  };
}
