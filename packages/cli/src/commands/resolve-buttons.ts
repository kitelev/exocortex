import { Command } from "commander";
import { existsSync } from "fs";
import { resolve, relative, isAbsolute, sep as pathSep } from "path";
import {
  InMemoryTripleStore,
  FolderRepairService,
  resolveCommandButtonSet,
  liveClock,
  type CommandButton,
  type CommandButtonSet,
  type IClock,
} from "@kitelev/exocortex-core";
import { ErrorHandler, type OutputFormat } from "../utils/ErrorHandler.js";
import {
  TargetNotFoundError,
  TargetOutsideVaultError,
  VaultNotFoundError,
} from "../utils/errors/index.js";
import { ExitCodes } from "../utils/ExitCodes.js";
import { nonAssetFileReason } from "../utils/assetTargetFile.js";
import { FileSystemVaultAdapter } from "../adapters/FileSystemVaultAdapter.js";
import { createIsInWrongFolderHostFunction } from "../precondition/createIsInWrongFolderHostFunction.js";
import { createHasEmptyPropertiesHostFunction } from "../precondition/createHasEmptyPropertiesHostFunction.js";
import { StderrLogger } from "../infrastructure/StderrLogger";
import {
  loadVaultTriples,
  cacheLoadNotice,
  skippedFilesNotice,
  targetSkippedNotice,
} from "../cache/loadVaultTriples.js";

// req e11cfb66 — the frontmatter-ref helpers moved into core with the button
// computation; re-exported for the CLI modules that import them from here (`apply`).
export {
  cleanRef,
  extractClasses,
  deriveStoreSymbolicClasses,
} from "@kitelev/exocortex-core";

/**
 * Issue #3833 — `resolve-inline-buttons <target>` prints the command button-set the
 * plugin resolves for an asset's page BEFORE the (downstream, out-of-scope)
 * RFC-024 class-panel filter: **Layer A** (binding-match via the class
 * hierarchy, `CommandResolver.resolveForAssetMulti`) **∩ Layer B**
 * (precondition-eval, `PreconditionEvaluator.evaluate` per command). For the
 * common case (no `exo__Layout` panel) this equals the live rendered set.
 *
 * This is the authoritative button-visibility oracle for layout auditing — it
 * mirrors the plugin caller `DynamicCommandButtonGroupBuilder.resolveViaFullPath`
 * exactly (`resolveForAssetMulti` then per-command `evaluate`, keeping the
 * resolver's `(priority, depth, order)` ordering). ⚠ It is STRICTLY more complete
 * than `apply <cliName> --dry-run`. ⛔ The blanket «never checks Layer A» was
 * true until ticket e96eb614: `apply` now DOES consult the binding layer, but
 * only when the command declares a binding at all, and it reports a single
 * refusal — a bound-but-hidden command and a never-bound command are still
 * indistinguishable under dry-run but distinct here
 * (`--show-hidden` surfaces the bound-but-hidden ones with reason
 * `precondition-false`).
 *
 * Scope: reflects the inline-button layout surface. The command palette is a
 * separate path (`findPaletteEnabledCommands`) and the RFC-024 class panel
 * filter (`exo__Layout` include/exclude) is applied downstream of this in the
 * plugin — both are deliberately out of scope; the binding ∩ precondition
 * intersection is what layout curation (e.g. the D2 not-a-prototype gating)
 * operates on.
 *
 * req e11cfb66 (RFC 40ada8af slice 1): the computation itself lives in core
 * (`resolveCommandButtonSet`) so every surface computes it the same way; this
 * command keeps argument parsing, the target-path checks, graph loading (with
 * its stderr notices) and printing. Its output is byte-identical to the
 * pre-move command (`resolve-buttons-golden-e11cfb66.integration.test.ts`).
 */

export interface ResolveButtonsOptions {
  vault: string;
  json?: boolean;
  showHidden?: boolean;
  // #4264 — build the triple store from the persistent per-file cache
  // (`loadVaultTriples`) instead of a full vault parse. Read-only command: no
  // write-through. Default off: without the flag the command is byte-identical.
  useCache?: boolean;
}

/**
 * #4264 — how {@link resolveButtons} loads the vault. The default (no cache,
 * no log) is the pre-#4264 full parse.
 */
export interface ResolveButtonsLoadOptions {
  /** `true` → `loadVaultTriples({ useCache: true })` (hit / delta / rebuild). */
  useCache?: boolean;
  /**
   * Receives the one-line cache notice (`cacheLoadNotice`) when `useCache` is
   * set, and (#4274) the loader's skipped-files notice plus the line naming the
   * target when the target itself was skipped — on either load path. Kept out of {@link ResolveButtonsResult} on purpose: that object IS the
   * `--json` stdout document and must stay byte-identical with and without the
   * flag — the command routes this to stderr.
   */
  log?: (line: string) => void;
}

/** One command in the resolved button-set (core's {@link CommandButton}). */
export type ButtonEntry = CommandButton;

/** Structured result of {@link resolveButtons} (core's {@link CommandButtonSet}). */
export type ResolveButtonsResult = CommandButtonSet;

/**
 * Resolve the actual command button-set for a target asset — the core of the
 * `resolve-buttons` command, exported for production-shape testing (real vault
 * → NoteToRDFConverter → CommandResolver → PreconditionEvaluator, no mocks).
 *
 * @throws {VaultNotFoundError} when `vaultPath` does not exist.
 * @throws {TargetNotFoundError} when the target is missing, is a folder, or is not a
 *   file the vault loader reads (bug 8898e792: not `.md`, a link to a file, behind a folder
 *   link the walk does not follow).
 * @throws {TargetOutsideVaultError} when the target resolves outside the vault.
 *   Both carry their exit code in the type (bug 71f73c67), not in the path.
 */
export async function resolveButtons(
  vaultPath: string,
  targetRelative: string,
  clock: IClock = liveClock(),
  load: ResolveButtonsLoadOptions = {},
): Promise<ResolveButtonsResult> {
  const resolvedVault = resolve(vaultPath);
  if (!existsSync(resolvedVault)) {
    throw new VaultNotFoundError(resolvedVault);
  }

  const targetPath = resolve(resolvedVault, targetRelative);
  if (!existsSync(targetPath)) {
    throw new TargetNotFoundError(targetRelative);
  }
  // Issue #3788 parity — canonicalise to a vault-relative path before deriving
  // the subject IRI. The store is keyed by each note's vault-relative
  // `vaultPathToIRI(path)`; an absolute / escaping path yields a malformed IRI
  // no subject matches, so every precondition ASK binds nothing (false).
  const vaultRelative = relative(resolvedVault, targetPath);
  if (
    vaultRelative === ".." ||
    vaultRelative.startsWith(`..${pathSep}`) ||
    isAbsolute(vaultRelative)
  ) {
    throw new TargetOutsideVaultError(targetRelative, resolvedVault);
  }

  // Build the triple store from the whole vault (same machinery as `apply`).
  // #4264: through the shared loader — the default is the same full
  // `convertVault()` as before; `useCache` takes the per-file cache path.
  const vaultAdapter = new FileSystemVaultAdapter(resolvedVault);
  // Bug 6bda4218 — a folder is not an asset: refused as a missing target (same
  // refusal as `card`, req 5a88440e item 12), not an empty button set. Checked
  // before the graph load, so a refusal costs no vault read.
  const node = vaultAdapter.getAbstractFileByPath(vaultRelative);
  if (node === null || !("basename" in node)) {
    throw new TargetNotFoundError(targetRelative, "not a file");
  }
  // Bug 8898e792 — a non-.md file and a link to a file are not assets either.
  const nonAsset = nonAssetFileReason(vaultAdapter, resolvedVault, vaultRelative);
  if (nonAsset !== null) {
    throw new TargetNotFoundError(targetRelative, nonAsset);
  }
  const useCache = load.useCache ?? false;
  const loaded = await loadVaultTriples(resolvedVault, {
    useCache,
    vaultAdapter,
  });
  if (useCache) {
    load.log?.(cacheLoadNotice(loaded));
  }
  // #4274 — the files the loader dropped, and whether the TARGET is one of
  // them (then every command reads as hidden for a reason the buttons can't
  // show). Through `load.log` = stderr: `--json` stdout stays one document.
  const skippedNotice = skippedFilesNotice(loaded);
  if (skippedNotice !== null) load.log?.(skippedNotice);
  const targetNotice = targetSkippedNotice(loaded, vaultRelative);
  if (targetNotice !== null) load.log?.(targetNotice);
  const tripleStore = new InMemoryTripleStore();
  await tripleStore.addAll(loaded.triples);

  // req e11cfb66 — the computation is core's. The CLI supplies the two
  // precondition host functions that need its vault adapter (mirrors
  // ExocortexPlugin.ts / apply.ts) and its stderr logger.
  const folderRepairService = new FolderRepairService(vaultAdapter);
  const set = await resolveCommandButtonSet({
    tripleStore,
    vault: vaultAdapter,
    targetPath: vaultRelative,
    hostFunctions: {
      isInWrongFolder: createIsInWrongFolderHostFunction(
        vaultAdapter,
        folderRepairService,
      ),
      hasObsoleteProperties: createHasEmptyPropertiesHostFunction(vaultAdapter),
    },
    clock,
    logger: StderrLogger,
  });

  // Explicit fields: this object IS the `--json` stdout document.
  return {
    target: set.target,
    classes: set.classes,
    prototype: set.prototype,
    visible: set.visible,
    hidden: set.hidden,
  };
}

function printHuman(result: ResolveButtonsResult, showHidden: boolean): void {
  const fmt = (e: ButtonEntry): string =>
    `${e.label}${e.cliName ? `  (${e.cliName})` : ""}`;
  console.log(
    `Command buttons on "${result.target}" (${result.visible.length} visible):`,
  );
  if (result.visible.length === 0) {
    console.log("  (none)");
  } else {
    for (const e of result.visible) console.log(`  ✓ ${fmt(e)}`);
  }
  if (showHidden) {
    console.log(
      `\nHidden by precondition (${result.hidden.length}):`,
    );
    if (result.hidden.length === 0) {
      console.log("  (none)");
    } else {
      for (const e of result.hidden) {
        console.log(`  ✗ ${fmt(e)} — precondition not satisfied`);
      }
    }
  }
}

/**
 * `exocortex resolve-inline-buttons <target> [--vault <v>] [--json] [--show-hidden] [--use-cache]`
 * — Issue #3833. The authoritative inline-button-visibility oracle.
 * (Aliased `resolve-buttons` for back-compat; `--use-cache` — #4264.)
 */
export function resolveButtonsCommand(): Command {
  return new Command("resolve-inline-buttons")
    .alias("resolve-buttons")
    .description(
      "Print the actual command button-set for an asset — binding-match ∩ " +
        "precondition-eval (Issue #3833). The authoritative button-visibility " +
        "oracle; strictly more complete than `apply --dry-run` (precondition-only).",
    )
    .argument(
      "<target>",
      "Vault-relative path to the target asset (a .md file, not a link to a file)",
    )
    .option("--vault <path>", "Path to Obsidian vault", process.cwd())
    .option("--json", "Emit structured JSON instead of human-readable text")
    .option(
      "--show-hidden",
      "Also list commands that bind but are hidden by their precondition",
    )
    .option(
      "--use-cache",
      "Use the persistent triple cache (faster vault loading); notes are not changed, the cache file may be rebuilt or updated",
    )
    .action(async (targetArg: string, options: ResolveButtonsOptions) => {
      // LOW#4 (#3833) — honour --json on the error path too, so a failing
      // resolve-inline-buttons emits a structured JSON error (ErrorHandler json mode)
      // instead of human text. Mirrors the resolve/validate-* convention.
      ErrorHandler.setFormat((options.json ? "json" : "text") as OutputFormat);
      try {
        // #4264 — the cache notice goes to stderr so `--json` stdout stays the
        // single document it is without the flag.
        const result = await resolveButtons(options.vault, targetArg, undefined, {
          useCache: options.useCache ?? false,
          log: (line) => process.stderr.write(`${line}\n`),
        });
        if (options.json) {
          const payload = options.showHidden
            ? result
            : { ...result, hidden: [] };
          console.log(JSON.stringify(payload, null, 2));
        } else {
          printHuman(result, options.showHidden ?? false);
        }
      } catch (error) {
        ErrorHandler.handle(error as Error);
        process.exit(ExitCodes.OPERATION_FAILED);
      }
    });
}
