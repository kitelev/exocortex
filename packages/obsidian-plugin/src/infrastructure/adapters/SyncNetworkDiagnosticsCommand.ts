import { platformApiBase, redactTokens } from "@kitelev/exocortex-core";

import type { SyncSpecCollection } from "./SyncDepsFactory";
import { secretKeyFor } from "./SyncHostBinding";
import {
  DEFAULT_REDIRECT_PROBE_URL,
  formatSyncNetworkDiagnostics,
  runSyncNetworkDiagnostics,
  type FetchLike,
  type NetworkDiagnosticsReport,
} from "./SyncNetworkDiagnostics";

/**
 * «Exocortex: Diagnose sync network (fetch)» — req 8b57d8f5 (ems__Bug a9b9e465).
 *
 * Wiring of {@link runSyncNetworkDiagnostics}: the host and the token are the
 * sync's own — the host binding decided while the sync set is collected, and
 * the stored secret of THAT platform (`secretKeyFor`). Nothing here touches the
 * sync transport, which stays on `requestUrl`. Registered on desktop AND mobile
 * (Desktop↔Mobile Command Parity): the point is to run it on a phone.
 */

export const SYNC_NETWORK_DIAGNOSTICS_COMMAND_ID = "exosync-diagnose-network";
export const SYNC_NETWORK_DIAGNOSTICS_COMMAND_NAME = "Diagnose sync network (fetch)";

/** Fallback read target when the vault has no GitHub sync unit: a public repository. */
const PUBLIC_READ_PATH = "/repos/kitelev/exocortex";

export interface DiagnosticsTarget {
  apiBase: string;
  sourcePlatform: "github" | "gitlab";
  host: string;
  readPath: string;
}

/** API base and read path of the bound host of a collected sync set. */
export function diagnosticsTargetFor(
  collection: Pick<SyncSpecCollection, "specs" | "binding">,
): DiagnosticsTarget {
  const { binding } = collection;
  const apiBase = platformApiBase(binding.platform, binding.host);
  if (binding.platform === "github") {
    const spec = collection.specs[0];
    const readPath =
      spec === undefined
        ? PUBLIC_READ_PATH
        : `/repos/${encodeURIComponent(spec.owner)}/${encodeURIComponent(spec.repo)}/git/ref/heads/${spec.branch
            .split("/")
            .map(encodeURIComponent)
            .join("/")}`;
    return { apiBase, sourcePlatform: "github", host: binding.host, readPath };
  }
  return { apiBase, sourcePlatform: "gitlab", host: binding.host, readPath: "/version" };
}

export interface SyncNetworkDiagnosticsDeps {
  /** The sync set collector (`collectSyncRepoSpecs`) — gives the host binding. */
  collectSpecs: () => Promise<Pick<SyncSpecCollection, "specs" | "binding">>;
  /** Read a stored secret by key (`LocalSecretsStore.getSecret`). */
  readSecret: (key: string) => Promise<string | null>;
  fetch: FetchLike;
  isMobile: boolean;
  notify: (message: string) => void;
  /** Log sink for the report lines (the plugin logger). */
  log: (message: string) => void;
  /** Show the report to the user (a modal in the plugin). */
  showReport: (lines: string[]) => void;
  /** Per-step deadline override (tests). */
  stepTimeoutMs?: number;
}

export class SyncNetworkDiagnosticsCommand {
  private running = false;

  constructor(private readonly deps: SyncNetworkDiagnosticsDeps) {}

  /** Run the diagnostics; never throws. Returns the report (null when it could not start). */
  async invoke(): Promise<NetworkDiagnosticsReport | null> {
    if (this.running) {
      this.deps.notify("Sync network diagnostics are already running");
      return null;
    }
    this.running = true;
    try {
      let target: DiagnosticsTarget;
      try {
        target = diagnosticsTargetFor(await this.deps.collectSpecs());
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.deps.notify(`Sync network diagnostics: no host binding — ${redactTokens(message)}`);
        return null;
      }
      let token: string | null;
      try {
        token = await this.deps.readSecret(secretKeyFor(target.sourcePlatform));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.deps.notify(`Sync network diagnostics: the stored token could not be read — ${redactTokens(message)}`);
        return null;
      }
      this.deps.notify(`Sync network diagnostics: checking ${target.host}…`);
      const report = await runSyncNetworkDiagnostics({
        fetch: this.deps.fetch,
        apiBase: target.apiBase,
        sourcePlatform: target.sourcePlatform,
        host: target.host,
        token,
        readPath: target.readPath,
        redirectProbeUrl: DEFAULT_REDIRECT_PROBE_URL,
        isMobile: this.deps.isMobile,
        ...(this.deps.stepTimeoutMs !== undefined ? { stepTimeoutMs: this.deps.stepTimeoutMs } : {}),
      });
      const lines = formatSyncNetworkDiagnostics(report);
      try {
        for (const line of lines) this.deps.log(`[ExoSync diagnostics] ${line}`);
      } catch {
        // The modal below still carries the report.
      }
      try {
        this.deps.showReport(lines);
      } catch {
        // The log lines above carry the report.
        this.deps.notify("Sync network diagnostics: the report could not be shown — see the plugin log");
      }
      return report;
    } finally {
      this.running = false;
    }
  }
}

/** Structural slice of `Plugin.addCommand` (no `obsidian` runtime import). */
export interface SyncNetworkDiagnosticsRegistrar {
  addCommand(command: { id: string; name: string; callback: () => void }): unknown;
}

/** Register the command — unconditionally, on desktop and mobile. */
export function registerSyncNetworkDiagnosticsCommand(
  plugin: SyncNetworkDiagnosticsRegistrar,
  command: SyncNetworkDiagnosticsCommand,
): void {
  plugin.addCommand({
    id: SYNC_NETWORK_DIAGNOSTICS_COMMAND_ID,
    name: SYNC_NETWORK_DIAGNOSTICS_COMMAND_NAME,
    callback: () => {
      void command.invoke();
    },
  });
}
