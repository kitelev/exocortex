/**
 * The process of a profile generation runs under `sandbox-exec` (requirement
 * d8949e7d): it may read and write only its generation directory and read the
 * node and CLI installation; every user home, `/Volumes`, the temporary
 * directories and the copies directory are otherwise denied, and so is
 * outbound network. In `sandbox-exec` profiles the last matching rule wins, so
 * the allows follow the denies.
 */
import { spawn, type ChildProcess } from "child_process";
import { existsSync, realpathSync } from "fs";
import { dirname } from "path";
import { checkSandboxPath } from "./profileConfig.js";

/** The `sandbox-exec` binary of macOS. */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** Trees denied to every profile process (besides the copies directory). */
export const DENIED_TREES: readonly string[] = ["/Users", "/Volumes", "/private/tmp", "/private/var/folders"];

export interface SandboxPaths {
  /** The generation directory: the copy, its home, temporary directory and socket. */
  generation: string;
  /** The copies directory: every other profile's copies are under it. */
  copies: string;
  /** Read-only trees: the node and CLI installation. */
  readOnly: string[];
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
  const all = [paths.generation, paths.copies, ...paths.readOnly];
  for (const path of all) checkSandboxPath(path, "a sandbox path");
  const metadata = new Set<string>();
  for (const path of [paths.generation, ...paths.readOnly]) for (const ancestor of ancestors(path)) metadata.add(ancestor);
  return [
    "(version 1)",
    "(allow default)",
    `(deny file-read* file-write* ${[...DENIED_TREES, paths.copies].map((p) => `(subpath ${literal(p)})`).join(" ")})`,
    "(deny network-outbound (remote ip))",
    // Path lookups stat the ancestors of what is allowed; their listing stays denied.
    `(allow file-read-metadata ${[...metadata].map((p) => `(literal ${literal(p)})`).join(" ")})`,
    `(allow file-read* ${paths.readOnly.map((p) => `(subpath ${literal(p)})`).join(" ")})`,
    `(allow file-read* file-write* (subpath ${literal(paths.generation)}))`,
  ].join("\n");
}

/** What is needed to start the process of a generation. */
export interface LaunchSpec {
  profile: string;
  generation: string;
  vault: string;
  socket: string;
  home: string;
  tmp: string;
  copies: string;
}

/** Starts the process of a generation; its stdin is the pipe whose end stops it. */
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
  return dirname(dirname(realpathSync(entry)));
}

/** The real path of the node installation (`<prefix>/bin/node` → `<prefix>`). */
export function nodePrefix(execPath: string = process.execPath): string {
  return dirname(dirname(realpathSync(execPath)));
}

/** The production launcher: the process runs under `sandbox-exec` (macOS only). */
export function sandboxLauncher(entry: string, callTimeoutSeconds: number, execPath: string = process.execPath): ProfileLauncher {
  if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) {
    throw new Error(`--profiles needs ${SANDBOX_EXEC} (macOS): a profile process never runs without the sandbox`);
  }
  const readOnly = [nodePrefix(execPath), cliPackageDir(entry)];
  return {
    sandboxed: true,
    launch(spec) {
      const profile = sandboxProfile({ generation: spec.generation, copies: spec.copies, readOnly });
      return spawn(SANDBOX_EXEC, ["-p", profile, realpathSync(execPath), ...profileProcessArgs(realpathSync(entry), spec, callTimeoutSeconds)], {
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
