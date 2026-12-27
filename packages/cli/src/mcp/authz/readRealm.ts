/** Separate opt-in, read-only A1 realm. One private generation per request
 * (no cross-request cache reuse until reviewed). No live writes.
 */
import { randomBytes } from "crypto";
import {
  mkdirSync,
  rmSync,
  realpathSync,
  existsSync,
  opendirSync,
  lstatSync,
} from "fs";
import { join } from "path";
import type { IncomingMessage, ServerResponse } from "http";
import type { AccessGrant } from "../oauth/authState.js";
import type { AuthorizedRealmHandler } from "../oauth/authServer.js";
import { McpServer, type JsonRpcMessage } from "../McpServer.js";
import { createMcpHttpHandler } from "../httpTransport.js";
import { createGroupKillingCliRunner, type CliRunner } from "../cliRunner.js";
import {
  SANDBOX_EXEC,
  cliPackageDir,
  checkReadOnly,
  protectedHomes,
  sandboxProfile,
  generationLayout,
} from "../profiles/profileSandbox.js";
import { CliProfileResolver } from "../../services/CliProfileResolver.js";
import { TS_FLOOR_ASSETSPACE_UIDS } from "../../services/CliProfileResolver.js";
import { within, sandboxPathProblem } from "../profiles/profileConfig.js";
import { privateDirectory, compilePolicy, refused, sha256 } from "./policy.js";
import {
  readRealmConfig,
  readSourceManifest,
  type ReadRealmConfig,
} from "./config.js";
import {
  prepareAuthorizedProjection,
  boundaryRevision,
  verifySourceSnapshot,
  type ProfileBoundary,
} from "./projection.js";

export interface ReadRealmOptions {
  configPath: string;
  initial: ReadRealmConfig;
  source: string;
  exoProfile: string;
  copies: string;
  version: string;
  makeRunner: (generation: string) => CliRunner;
  /** Test seam; production resolves the actual profile effective set. */
  boundary?: () => Promise<ProfileBoundary>;
}
function reply(res: ServerResponse, status: number, error: string): void {
  const body = JSON.stringify({ error });
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(body)),
  });
  res.end(body);
}
export function validateControlPlane(
  configPath: string,
  config: ReadRealmConfig,
  forbidden: readonly string[],
): void {
  for (const p of [configPath, config.policyDir, config.sourceManifest]) {
    if (forbidden.some((root) => within(p, root) || within(root, p)))
      return refused();
    if (sandboxPathProblem(p, "authorized control plane") !== null)
      return refused();
  }
}
export function generationName(realm: string): string {
  return "a1-" + sha256(realm).slice(0, 12);
}

/** Bound the existing profile resolver's walk before it reads any source.
 * The source is an administrator-pinned immutable snapshot; concurrent OS-level
 * writers are outside this trust boundary. Hidden and node_modules directories
 * are skipped just as the canonical resolver skips them. */
export function boundSourceSnapshot(source: string): void {
  let files = 0,
    entries = 0,
    bytes = 0;
  const stack = [source];
  while (stack.length) {
    const path = stack.pop()!;
    if (realpathSync.native(path) !== path) return refused();
    const dir = opendirSync(path);
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        if (++entries > 8192) return refused();
        const p = join(path, entry.name);
        if (entry.isSymbolicLink()) return refused();
        if (entry.isDirectory()) {
          if (!entry.name.startsWith(".") && entry.name !== "node_modules")
            stack.push(p);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          const st = lstatSync(p);
          if (
            !st.isFile() ||
            st.nlink !== 1 ||
            st.size > 512 * 1024 ||
            ++files > 2048
          )
            return refused();
          bytes += st.size;
          if (bytes > 64 * 1024 * 1024) return refused();
        }
      }
    } finally {
      dir.closeSync();
    }
  }
}

export class AuthorizedReadRealm implements AuthorizedRealmHandler {
  readonly realm: string;
  private busy = false;
  private readonly directory: string;
  constructor(private readonly options: ReadRealmOptions) {
    this.realm = options.initial.realm;
    this.directory = join(options.copies, generationName(this.realm));
  }
  private live(): ReadRealmConfig {
    const c = readRealmConfig(this.options.configPath);
    if (
      c.realm !== this.realm ||
      c.policyDir !== this.options.initial.policyDir ||
      c.sourceManifest !== this.options.initial.sourceManifest
    )
      return refused();
    return c;
  }
  private async boundary(): Promise<ProfileBoundary> {
    if (this.options.boundary) return this.options.boundary();
    boundSourceSnapshot(this.options.source);
    const outcome = await new CliProfileResolver({
      vaultPath: this.options.source,
      warn: () => {},
    }).resolveFilter(this.options.exoProfile);
    if (
      outcome.outcome !== "engaged" ||
      outcome.result.untranslated.some(
        (uid) => !TS_FLOOR_ASSETSPACE_UIDS.has(uid),
      )
    )
      return refused();
    return outcome.result;
  }
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    grant: AccessGrant,
    currentGrant: () => boolean,
  ): Promise<void> {
    if (this.busy) {
      req.resume();
      reply(res, 429, "authorized_read_busy");
      return;
    }
    let config: ReadRealmConfig;
    try {
      config = this.live();
      if (
        grant.owner === null ||
        grant.profile !== this.realm ||
        !config.principals.has(grant.owner) ||
        !currentGrant()
      )
        return refused();
      compilePolicy(config.policyDir, config.policyDigest, this.realm);
      readSourceManifest(config);
    } catch {
      req.resume();
      reply(res, 403, "authorized_read_unavailable");
      return;
    }
    const binding = config.principals.get(grant.owner)!;
    const current = (): boolean => {
      try {
        if (!currentGrant()) return false;
        const c = this.live();
        if (c.revision !== config.revision) return false;
        compilePolicy(c.policyDir, c.policyDigest, this.realm);
        readSourceManifest(c);
        return true;
      } catch {
        return false;
      }
    };
    this.busy = true;
    let generation: string | undefined;
    let madeGeneration = false;
    let capturedBoundary: string | undefined;
    const releaseCurrent = async (): Promise<boolean> => {
      try {
        if (!current() || capturedBoundary === undefined) return false;
        const boundary = await this.boundary();
        if (boundaryRevision(boundary) !== capturedBoundary) return false;
        verifySourceSnapshot(this.options.source, config, boundary);
        return current();
      } catch {
        return false;
      }
    };
    try {
      // The existing HTTP parser handles body limits/malformed/notification
      // semantics before a generation is built. One read at a time in A1.
      const handler = createMcpHttpHandler(
        {
          handle: async (message: JsonRpcMessage, context = {}) => {
            if (!current()) return refused();
            const boundary = await this.boundary();
            capturedBoundary = boundaryRevision(boundary);
            if (!current()) return refused();
            mkdirSync(this.directory, { recursive: true, mode: 0o700 });
            privateDirectory(this.directory);
            // Fits the canonical profile sweep shape after a crash.
            generation = join(
              this.directory,
              "g" + Date.now().toString(36) + randomBytes(3).toString("hex"),
            );
            mkdirSync(generation, { mode: 0o700 });
            madeGeneration = true;
            const layout = generationLayout(generation);
            for (const d of [layout.vault, layout.home, layout.tmp])
              mkdirSync(d, { mode: 0o700 });
            mkdirSync(join(layout.vault, ".exocortex", "cache"), {
              recursive: true,
              mode: 0o700,
            });
            const projection = prepareAuthorizedProjection(
              this.options.source,
              layout.vault,
              config,
              binding,
              boundary,
            );
            if (!current()) return refused();
            const server = new McpServer({
              runCli: this.options.makeRunner(generation),
              version: this.options.version,
              readOnly: { vault: layout.vault, authorized: projection },
            });
            return server.handle(message, context);
          },
        },
        { beforeResponse: releaseCurrent, maxConcurrentCalls: 1 },
      );
      await handler(req, res);
    } catch {
      if (!res.headersSent) reply(res, 503, "authorized_read_unavailable");
      else if (!res.writableEnded) res.destroy();
    } finally {
      if (madeGeneration && generation !== undefined) {
        // Never remove anything but the fresh path created by this request.
        try {
          if (realpathSync.native(generation) === generation)
            rmSync(generation, { recursive: true, force: true });
        } catch {
          /* startup sweep handles orphan generations */
        }
      }
      this.busy = false;
    }
  }
}

/** Production direct CLI sandbox (macOS); no unconfined fallback. The
 * established profile sandbox is narrowed further to generation cache/temp
 * only writes and no socket/network. */
export function authorizedRunnerFactory(
  entry: string,
  timeoutMs: number,
  denied: string[],
  home: string,
  running: Set<number>,
): (generation: string) => CliRunner {
  if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC))
    return refused();
  const node = realpathSync.native(process.execPath),
    script = realpathSync.native(entry);
  const readOnly = [node, cliPackageDir(script)];
  checkReadOnly(readOnly, denied, protectedHomes(home));
  return (generation) => {
    const layout = generationLayout(generation);
    const profile =
      sandboxProfile({ generation, readOnly, denied, node }) +
      '\n(deny file-write* (subpath "' +
      layout.vault +
      '"))' +
      '\n(allow file-write* (subpath "' +
      join(layout.vault, ".exocortex", "cache") +
      '"))' +
      "\n(deny network*)";
    return createGroupKillingCliRunner(script, {
      timeoutMs: Math.min(35_000, timeoutMs),
      maxBufferBytes: 4 * 1024 * 1024,
      running,
      env: {
        HOME: layout.home,
        TMPDIR: layout.tmp,
        PATH: "/usr/bin:/bin",
        NODE_OPTIONS: "--max-old-space-size=768",
      },
      launch: {
        executable: "/usr/bin/nice",
        prefix: ["-n", "10", SANDBOX_EXEC, "-p", profile, node],
        cwd: generation,
      },
    });
  };
}
