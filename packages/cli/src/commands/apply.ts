import { Command } from "commander";
import {
  extractClasses,
  deriveStoreSymbolicClasses,
  cleanRef,
} from "./resolve-buttons.js";
import { Namespace } from "@kitelev/exocortex-core";
import { existsSync } from "fs";
import { resolve, relative, isAbsolute, sep as pathSep } from "path";
import {
  InMemoryTripleStore,
  // Ticket 534a7a46 — read next to the store it reads from: the declared-range
  // resolver handed to GroundingExecutor below.
  createTripleStoreDeclaredRanges,
  CommandResolver,
  PreconditionEvaluator,
  GroundingExecutor,
  ServiceRegistry,
  GenericAssetCreationService,
  ArchiveAssetService,
  FixMissingLabelService,
  FolderRepairService,
  PropertyCleanupService,
  RenameToUidService,
  EffortStatusWorkflow,
  StatusTimestampService,
  TaskStatusService,
  WorkflowResolver,
  NamedQueryRunner,
  stripTemplateFrontmatter,
  createVaultFrontmatterClassLabelResolver,
  createVaultFrontmatterRefToFolderResolver,
  createVaultFrontmatterRefToFrontmatterResolver,
  registerDefaultHostFunctions,
  findMissingInputError,
  findInputSchemaViolation,
  vaultPathToIRI,
  IRI,
  labelTermBearers,
  liveClock,
  frozenClock,
  liveUidGenerator,
  seededUidGenerator,
  isCreationGateRefusal,
  withCreationGate,
  type EvalContext,
  type IClock,
  type IFile,
  type IUidGenerator,
} from "@kitelev/exocortex-core";
import { ErrorHandler, type OutputFormat } from "../utils/ErrorHandler.js";
import {
  VaultNotFoundError,
  InvalidArgumentsError,
} from "../utils/errors/index.js";
import { ExitCodes } from "../utils/ExitCodes.js";
import { FileSystemVaultAdapter } from "../adapters/FileSystemVaultAdapter.js";
import { TripleStoreIndexedFsAdapter } from "../adapters/TripleStoreIndexedFsAdapter.js";
import { createIsInWrongFolderHostFunction } from "../precondition/createIsInWrongFolderHostFunction.js";
import { createHasEmptyPropertiesHostFunction } from "../precondition/createHasEmptyPropertiesHostFunction.js";
import { populateCliServiceRegistry } from "../services/CliServiceRegistryPopulator.js";
import {
  createCliCreationGateSession,
  createTripleStorePolicySource,
} from "../services/CreationGateCli.js";
import {
  createTripleStoreStatementsAbout,
} from "../services/CreationGateStatements.js";
import { FsQueryBodyResolver } from "../services/FsQueryBodyResolver.js";
import { registerOrderSpecFromVault } from "../services/registerOrderSpec.js";
import { StderrLogger } from "../infrastructure/StderrLogger";
import {
  loadVaultTriples,
  cacheLoadNotice,
  skippedFilesNotice,
  targetSkippedNotice,
  writeThroughCache,
  writeThroughNotice,
} from "../cache/loadVaultTriples.js";

export interface ApplyOptions {
  vault: string;
  output?: OutputFormat;
  dryRun?: boolean;
  yes?: boolean;
  input?: string;
  seed?: string;
  frozenClock?: string;
  // Issue #3906 — emit a machine-readable JSON envelope describing what the
  // apply invocation created, symmetric with `create`'s structured output and
  // `query --format json`. When set, stdout is a single JSON object and the
  // human-readable ✅/📊 notices are suppressed so the object parses cleanly.
  json?: boolean;
  // #4264 — load the triple store from the persistent per-file cache
  // (`loadVaultTriples`, hit / delta / rebuild) instead of a full vault parse.
  // Default off: without the flag the command is byte-identical to before.
  useCache?: boolean;
  // #4264 — with --use-cache: after a grounding executed, fold what it wrote
  // into the persisted cache in THIS process (the delta is paid here, so the
  // next --use-cache process is a plain hit). Default off — measured on the
  // bot's 3-writer chain the delta is cheaper when the NEXT reader pays it
  // (delta-only), and write-through only wins when readers outnumber writers,
  // which is a property of the consumer's workload, hence its call (decision
  // ae0b4fce). Refused without --use-cache: there is nothing to write through to.
  writeThrough?: boolean;
}

/**
 * Issue #3906 — a single asset written to disk by an apply run, mirroring the
 * `create` command's `{uuid,path,label}` output shape. `uuid` is the created
 * file's `exo__Asset_uid` (its UUID-canon basename), `path` is the file's
 * vault-relative path, `label` its `exo__Asset_label`.
 */
interface CreatedAsset {
  uuid: string;
  path: string;
  label: string;
}

/**
 * Issue #3906 — per-target execution outcome: the success flag PLUS the assets
 * created on disk (for `--json` / the human path-append). `executeOnTarget`
 * returns this instead of a bare boolean so the action handler can aggregate a
 * `created` array across a multi-target (stdin-piped) run.
 */
interface TargetResult {
  ok: boolean;
  created: CreatedAsset[];
  /**
   * #4264 — `true` once the grounding was EXECUTED for this target (it may
   * still have failed part-way, e.g. a composite whose later step threw). A
   * dry-run, a refused precondition or an early argument error never reach
   * execution → `false`. Drives the write-through: anything that executed
   * may have touched the vault, whatever `ok` says.
   */
  executed: boolean;
  /**
   * req f5b79260 — the grounding failed because a vault-declared creation rule
   * (`exocmd__CreationGate`) refused a file it was about to create. The run
   * then exits PERMISSION_DENIED (4) instead of OPERATION_FAILED (5).
   */
  gateRefused?: boolean;
}

/**
 * Issue #3906/#3918 — build the `{uuid,path,label}` entry for a just-created
 * file, reading it FRESH from disk (getAbstractFileByPath = statSync,
 * getFrontmatter = readFileSync — no stale index). `uuid` is the created file's
 * UUID-canon basename (mirrors `create`'s `uuid = file.basename`), falling back
 * to the path tail if the adapter could not stat the just-written file; `label`
 * is read fresh from the created file's `exo__Asset_label`.
 */
function buildCreatedAsset(
  vaultAdapter: FileSystemVaultAdapter,
  createdPath: string,
): CreatedAsset {
  const createdNode = vaultAdapter.getAbstractFileByPath(createdPath);
  const createdFile =
    createdNode !== null && "basename" in createdNode
      ? (createdNode as IFile)
      : null;
  const createdFm = createdFile
    ? vaultAdapter.getFrontmatter(createdFile)
    : null;
  const labelRaw =
    createdFm && typeof createdFm === "object"
      ? (createdFm as Record<string, unknown>).exo__Asset_label
      : undefined;
  return {
    uuid:
      createdFile?.basename ??
      createdPath.replace(/^.*\//, "").replace(/\.md$/, ""),
    path: createdPath,
    label: typeof labelRaw === "string" ? labelRaw : "",
  };
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readStdinLines(): Promise<string[]> {
  if (process.stdin.isTTY) return [];
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf-8");
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/**
 * Resolve a slug (exocmd__Command_cliName) to its UUID via SPARQL lookup.
 * Returns null if not found, throws on ambiguity.
 */
function nodeValue(node: { value: string } | unknown): string {
  if (
    node &&
    typeof node === "object" &&
    "value" in (node as Record<string, unknown>)
  ) {
    const v = (node as { value: unknown }).value;
    return typeof v === "string" ? v : String(v);
  }
  return String(node);
}

async function resolveSlugToUuid(
  tripleStore: InMemoryTripleStore,
  slug: string,
): Promise<string | null> {
  const cliNameURI = new IRI(
    "https://exocortex.my/ontology/exocmd#Command_cliName",
  );
  const triples = await tripleStore.match(undefined, cliNameURI, undefined);
  const matches: string[] = [];
  for (const t of triples) {
    const objStr = nodeValue(t.object);
    if (objStr === slug) {
      const subjStr = nodeValue(t.subject);
      const match = subjStr.match(
        /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.md$/i,
      );
      if (match) matches.push(match[1]);
    }
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new InvalidArgumentsError(
      `Ambiguous cliName "${slug}" — resolves to ${matches.length} commands: ${matches.join(", ")}`,
      `Use the UUID directly: exocortex apply <uuid> <path>`,
    );
  }
  return matches[0];
}

/**
 * Look up whether the command asset is marked destructive (exocmd__Command_destructive).
 */
export async function isDestructive(
  tripleStore: InMemoryTripleStore,
  commandUid: string,
): Promise<boolean> {
  const destructiveURI = new IRI(
    "https://exocortex.my/ontology/exocmd#Command_destructive",
  );
  const triples = await tripleStore.match(undefined, destructiveURI, undefined);
  for (const t of triples) {
    const subjStr = nodeValue(t.subject);
    if (subjStr.includes(commandUid)) {
      const objStr = nodeValue(t.object);
      if (objStr === "true" || objStr === "True") return true;
    }
  }
  return false;
}

/**
 * Execute a command on a single target. Returns true on success.
 *
 * `clock` and `uidGen` are derived ONCE per `apply` invocation (in the action
 * handler) and threaded through here so multi-target stdin pipelines share the
 * same generator — `seededUidGenerator` increments its internal counter across
 * `.next()` calls, so per-target instantiation would restart at 0 and collide.
 */
async function executeOnTarget(
  vaultPath: string,
  tripleStore: InMemoryTripleStore,
  workflowResolver: WorkflowResolver,
  nodeFsAdapter: TripleStoreIndexedFsAdapter,
  commandUid: string,
  targetRelative: string,
  options: ApplyOptions,
  clock: IClock,
  uidGen: IUidGenerator,
): Promise<TargetResult> {
  // Issue #3906 — a failed target contributes no created assets.
  const failed: TargetResult = { ok: false, created: [], executed: false };
  const targetPath = resolve(vaultPath, targetRelative);
  if (!existsSync(targetPath)) {
    console.error(`❌ Target file not found: ${targetRelative}`);
    return failed;
  }

  // Issue #3788 — canonicalise the target to a vault-relative path before
  // deriving its IRI. The triple store is built by NoteToRDFConverter from
  // each note's VAULT-RELATIVE `file.path` (subject = `vaultPathToIRI(path)`),
  // so the precondition's `$target` only matches when it is bound to that same
  // vault-relative IRI. If the caller passes an ABSOLUTE path (or any path not
  // already relative to the vault root — common when a script resolves the
  // target to an absolute path), `vaultPathToIRI(targetRelative)` yields a
  // malformed `obsidian://vault//abs/...` IRI that no subject in the store
  // matches → `$target ems:Effort_status ?s` / `$target exo:Asset_uid ?u` bind
  // nothing → every SPARQL-ASK precondition returns false ("Precondition not
  // satisfied") even though the asset genuinely satisfies it, and the grounding
  // would mutate a phantom subject. The Obsidian plugin never hits this because
  // `TFile.path` is always vault-relative; the CLI is the only surface that
  // accepts a raw user-supplied path string, hence the parity gap.
  const vaultRelative = relative(vaultPath, targetPath);
  // `..`/`../…` (escapes the root) or an absolute result (different drive on
  // Windows) means the target is not inside the vault. Match the path boundary
  // (`..` exactly, or `..<sep>…`) rather than a bare `startsWith("..")`, so a
  // legitimate folder whose name merely begins with two dots is not rejected.
  if (
    vaultRelative === ".." ||
    vaultRelative.startsWith(`..${pathSep}`) ||
    isAbsolute(vaultRelative)
  ) {
    console.error(
      `❌ Target is outside the vault: ${targetRelative} (vault: ${vaultPath})`,
    );
    return failed;
  }

  const resolver = new CommandResolver(tripleStore, StderrLogger);
  const command = await resolver.loadCommand(commandUid);

  if (!command) {
    console.error(`❌ Command with UID "${commandUid}" not found.`);
    return failed;
  }

  // Destructive safety guard (T1.6)
  const destructive = await isDestructive(tripleStore, commandUid);
  if (destructive && !options.dryRun && !options.yes) {
    console.error(
      `❌ Command "${command.name}" is marked destructive. ` +
        `Add --dry-run to preview, or --yes to apply.`,
    );
    return failed;
  }

  const targetIRI = vaultPathToIRI(vaultRelative);

  // Shared adapter + services used by both precondition host functions
  // and grounding execution. Built once per target — these services are
  // stateless so a single instance covers both phases.
  const vaultAdapter = new FileSystemVaultAdapter(vaultPath);
  const folderRepairService = new FolderRepairService(vaultAdapter);

  // Precondition (Issue #3302 — register host functions so that
  // vault-declared `exocmd__Precondition_hostFunction` references resolve
  // instead of falling open via `evaluateHostFunction`'s `return true`
  // default. Mirrors plugin wiring in `ExocortexPlugin.ts`).
  const evaluator = new PreconditionEvaluator(tripleStore, undefined, {
    clock,
  });
  registerDefaultHostFunctions(evaluator);
  evaluator.registerHostFunction(
    "isInWrongFolder",
    createIsInWrongFolderHostFunction(vaultAdapter, folderRepairService),
  );
  // `hasObsoleteProperties` gates the homoiconic "Clean Properties" command
  // (asset 0da175e1) on the presence of empty frontmatter properties — same
  // fail-open fix as isInWrongFolder, mirrored on the CLI surface.
  evaluator.registerHostFunction(
    "hasObsoleteProperties",
    createHasEmptyPropertiesHostFunction(vaultAdapter),
  );

  // EvalContext populated with the fields the registered host functions
  // read — `filePath` for `isInWrongFolder`, `fileBasename` + `assetUid`
  // for `hasUidFilename` / `hasNonUidFilename`. Without these fields the
  // functions would fall closed on registered names, hiding commands the
  // CLI is otherwise meant to run.
  const targetNode = vaultAdapter.getAbstractFileByPath(vaultRelative);
  const targetFile =
    targetNode !== null && "basename" in targetNode
      ? (targetNode as IFile)
      : null;
  const targetFrontmatter = targetFile
    ? vaultAdapter.getFrontmatter(targetFile)
    : null;
  const assetUidRaw =
    targetFrontmatter && typeof targetFrontmatter === "object"
      ? (targetFrontmatter as Record<string, unknown>).exo__Asset_uid
      : undefined;
  // ── Layer A — binding gate (ticket e96eb614) ───────────────────────────────
  // `apply` resolved a command by its GLOBAL `cliName` and gated it on the
  // precondition alone, so a command whose CommandBindings declare
  // `targetClass = ems__Task | ems__Project` still ran against, say, a concept:
  // every conjunct of its composite precondition is NEGATIVE ("not archived",
  // "not a prototype", "not terminal"), and a non-Effort target satisfies them
  // all vacuously. The plugin never had the hole — its button-set comes from
  // the binding layer (`resolve-buttons` Layer A), which `apply` skipped.
  //
  // ⛔ The gate is CONDITIONAL on the command declaring a binding at all.
  // Measured on vault-exodev (re-measured 2026-09-26 by UID): 75 commands carry
  // a `cliName`, 63 of them have a CommandBinding, and 12 have NONE
  // (`set-label`, `set-label-keep-alias`, `cold-archive`, `set-planned-start`,
  // …). An unconditional gate would kill those 12 outright. "No binding declared" means "no declared class scope", not
  // "scope = nothing".
  // ⛔ One exception, accepted (review of PR #4384): a command whose label
  // it SHARES with a bound asset reads as bound (the binding's term-IRI
  // reference cannot tell the two bearers apart), and is then refused on every
  // classed target — the resolver cannot link an ambiguous reference either,
  // so the plugin shows no button for it. Live radius 0: every term label is
  // unique in the three vaults. Axis A10.
  //
  // Utility commands stay unaffected by construction: `repair-folder`,
  // `archive`, `rename-to-uid` and `set-ontology` bind to `exo__Asset`, the
  // root class, so the ancestor walk matches every asset.
  // ⛔ НЕ `resolver.findBindings()`: вызванный БЕЗ фильтров, он возвращает пусто
  //    всегда — `bindingMatches` требует непустой контекст (assetClass /
  //    prototypeChain / assetIRI) и при всех `undefined` отвечает `false`.
  //    ⛤ Прежняя редакция этого комментария называла причиной отсутствие
  //    `rdf:type exocmd#CommandBinding` при необъявленном TBox — это ОПРОВЕРГНУТО
  //    пробой ревьюера на той же фикстуре: тип эмитится (1 триплa), а
  //    `findBindings()` всё равно даёт 0. Вывод (ключеваться на предикате) верен,
  //    обоснование было ложным — и durable-комментарий с ложным механизмом
  //    опаснее его отсутствия ([[decision-surface-must-derive-from-mechanism]]).
  const bindingCommandTriples = await tripleStore.match(
    undefined,
    Namespace.EXOCMD.term("CommandBinding_command"),
    undefined,
  );
  // #4378 — match the binding's command reference by IDENTITY, not by IRI
  // substring. A `[[uid]]` to a command whose label is `prefix__Local` is
  // emitted as that label's term IRI, which carries no uid: the substring test
  // missed it and the gate was skipped (fail-OPEN). A term IRI names this
  // command iff the command bears it as its `exo__Asset_label`. An ambiguous
  // label (another asset bears it too) still counts as bound — the gate then
  // fails CLOSED, in step with the resolver, which leaves an ambiguous
  // reference unlinked (#4373).
  let commandIsBound = false;
  // uids bearing the command's label when the binding names it only through
  // an AMBIGUOUS term IRI — reported if the gate then refuses (#4378).
  let ambiguousBearers: string[] = [];
  for (const t of bindingCommandTriples) {
    if (String(t.object).includes(commandUid)) {
      commandIsBound = true;
      break;
    }
    if (t.object instanceof IRI) {
      const bearers = await labelTermBearers(tripleStore, t.object);
      if (bearers.some((b) => b.uid === commandUid)) {
        commandIsBound = true;
        if (bearers.length > 1) ambiguousBearers = bearers.map((b) => b.uid);
        break;
      }
    }
  }
  if (commandIsBound) {
    const frontmatterClasses = extractClasses(
      targetFrontmatter as Record<string, unknown> | null,
    );
    const storeClasses = await deriveStoreSymbolicClasses(
      tripleStore,
      targetIRI,
    );
    const assetClasses = [...new Set([...frontmatterClasses, ...storeClasses])];
    // ⛔ ЦЕЛЬ БЕЗ ОБЪЯВЛЕННОГО КЛАССА НЕ ГЕЙТИТСЯ (CRITICAL-1 ревью PR #4363).
    //    `resolveForAssetMulti` выходит `return []` на пустом `assetClasses`
    //    ДО универсального корня (`UNIVERSAL_ROOT_CLASS = "exo__Asset"`), поэтому
    //    команда, привязанная к корневому классу — `repair-folder`, `archive`,
    //    `rename-to-uid`, `set-ontology` — была бы отвергнута ровно на той
    //    популяции, ради которой её и зовут: на ассете со сломанным/пустым
    //    frontmatter. База такую цель не отвергала никогда ⇒ гейт обязан
    //    пропустить её, а не «на всякий случай» отказать.
    // ⛤ Прототип передаётся ТРЕТЬИМ аргументом (CRITICAL-2 того же ревью): без
    //    него команда, чей единственный биндинг — `targetPrototype`, отвергалась
    //    БЕЗУСЛОВНО, даже на цели с совпадающим прототипом. `resolve-buttons`,
    //    который этот гейт зеркалит, аргумент передаёт всегда.
    // ⛔ ОБЛАСТЬ ЭТОГО ГВАРДА ШИРЕ ЕГО ОБОСНОВАНИЯ, и это принятый компромисс, а
    //    не недосмотр (MEDIUM round-2 ревью PR #4363). Обоснование выше говорит
    //    про root-class-биндинги, а условие отключает гейт ЦЕЛИКОМ — в том числе
    //    для `targetAsset` (ему класс цели не нужен вовсе) и для обычного
    //    non-root `targetClass`. То есть на цели без объявленного класса команда
    //    проходит независимо от того, чем она привязана.
    //    Почему принято: (1) это НЕ хуже base — до этого PR гейта не было вовсе;
    //    (2) `targetAsset`-биндингов в vault-exodev сегодня **0**, а
    //    `targetPrototype` — **1** (независимый замер 2026-09-25), поэтому
    //    класс-независимая ветка усложнила бы код ради неиспользуемых данных.
    //    Ось A6 фиксирует поведение как НАМЕРЕННОЕ: если его менять — менять
    //    осознанно, а не молча.
    if (assetClasses.length > 0) {
      const prototypeIRI = cleanRef(
        (targetFrontmatter as Record<string, unknown> | null)?.[
          "exo__Asset_prototype"
        ],
      );
      // ems__Bug 6537d181 — membership only: resolveForAssetMulti loaded every
      // command bound to the target's classes, and their grounding warnings
      // ("… grounding skipped") were printed on every apply.
      const boundHere = await resolver.isCommandBoundToAsset(
        commandUid,
        targetIRI,
        assetClasses,
        prototypeIRI ?? undefined,
      );
      if (!boundHere) {
        console.error(
          `❌ "${command.name}" is not bound to the target's class on "${vaultRelative}".`,
        );
        console.error(
          `   Declared classes: ${assetClasses.join(", ")}.`,
        );
        if (ambiguousBearers.length > 0) {
          console.error(
            `   The command's label is ambiguous — borne by ${ambiguousBearers.join(", ")} — so its binding reference cannot be resolved.`,
          );
        }
        return failed;
      }
    }
  }

  const evalContext: EvalContext = {
    targetIRI,
    filePath: vaultRelative,
    fileBasename: targetFile?.basename,
    assetUid: typeof assetUidRaw === "string" ? assetUidRaw : undefined,
  };
  const preconditionPassed = await evaluator.evaluate(
    command.precondition,
    targetIRI,
    evalContext,
  );
  if (!preconditionPassed) {
    console.error(
      `❌ Precondition not satisfied for "${command.name}" on "${vaultRelative}".`,
    );
    return failed;
  }

  // Issue #4298 — parse --input BEFORE the dry-run early return. It used to be
  // parsed just above `groundingExecutor.execute`, i.e. on the far side of that
  // return, so a dry-run accepted an --input the real run rejects: a malformed
  // JSON string, or a well-formed one whose key the grounding never reads. Both
  // printed "precondition passed" with rc=0 while `--yes` refused with rc=5.
  // Parsing is pure (no vault access, no side effects), so hoisting it changes
  // nothing for the executing path — it only lets the preview see the same input.
  let userInput: Record<string, unknown> | undefined;
  if (options.input) {
    try {
      const parsed = JSON.parse(options.input);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        throw new Error("must be a JSON object");
      }
      userInput = parsed as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`❌ --input: invalid JSON object (${msg})`);
      return failed;
    }
  }

  // req 656bd2d9 — enforce the command's OWN declared input contract
  // (`exocmd__Grounding_inputSchema`), for BOTH paths at once: this sits ABOVE
  // the dry-run early return, so the preview and the real run share not just
  // the same function but the same call site, and cannot drift by construction.
  //
  // Independent of the `findMissingInputError` check below, which reads a value
  // TEMPLATE and is deliberately gated to the types whose executing branch
  // substitutes one (`property_set`, `property_append`, `property_replace`).
  // This one reads the declared schema, which no grounding carries by accident,
  // and it fires for a key the schema does not declare (silently written into a
  // created asset's frontmatter otherwise) or for a required key that nothing
  // declared supplies.
  const schemaViolation = findInputSchemaViolation(command.grounding, userInput);
  if (schemaViolation !== null) {
    console.error(
      `❌ "${command.name}" cannot run on "${vaultRelative}": ${schemaViolation}`,
    );
    return failed;
  }

  // Dry-run
  if (options.dryRun) {
    // Issue #4298 — a preview that cannot fail is not a preview. Ask the SAME
    // code the executor uses (`missingInputHint`, via `findMissingInputError`) whether
    // any statically-known value template references an input we were not given,
    // and refuse with the SAME wording and a non-zero exit — so a call copied
    // from a green dry-run actually runs.
    //
    // Silent by construction about `targetValueQuery` steps: their template is
    // produced by running a query, so it does not exist yet. Guessing there
    // could refuse a call that would have succeeded — worse than the false-green.
    const missingInput = findMissingInputError(command.grounding, userInput);
    if (missingInput !== null) {
      console.error(
        `❌ "${command.name}" cannot run on "${vaultRelative}": ${missingInput}`,
      );
      return failed;
    }
    // Issue #3906 — keep stdout clean in --json mode (the envelope is emitted
    // once by the action handler); a dry-run creates nothing → empty `created`.
    if (!options.json) {
      console.log(
        `🔍 Dry-run: would apply "${command.name}" to "${vaultRelative}" (precondition passed).`,
      );
    }
    return { ok: true, created: [], executed: false };
  }

  // Execute grounding
  //
  // req f5b79260 (ticket 316dd2be) — the creation gate wraps EVERY writer of
  // this composition that can create a file: the grounding engine's writer
  // (create_instance), GenericAssetCreationService (createRelatedTask &c.) and
  // the service factories' adapters (createAsset, instantiatePrototypeSubtree).
  // The rule assets come from the triple store this function already holds — no
  // extra walk of the vault. Readers stay on the plain adapters. A file a
  // composite step created earlier in the same run is found by later steps
  // through the session's execution journal (e.g. a prototype subtree's
  // children find their just-created root). No rule asset ⇒ every wrapper is a
  // pass-through.
  const creationGate = createCliCreationGateSession(
    nodeFsAdapter,
    createTripleStorePolicySource(tripleStore, nodeFsAdapter),
    createTripleStoreStatementsAbout(tripleStore, nodeFsAdapter),
  );
  const gatedVaultAdapter = withCreationGate(vaultAdapter, creationGate);
  const gatedFsAdapter = withCreationGate(nodeFsAdapter, creationGate);
  const serviceRegistry = new ServiceRegistry();
  const genericAssetCreationService = new GenericAssetCreationService(
    gatedVaultAdapter,
  ).withDeterminism({ clock, uidGenerator: uidGen });
  const archiveAssetService = new ArchiveAssetService(vaultAdapter);
  const propertyCleanupService = new PropertyCleanupService(vaultAdapter);
  const fixMissingLabelService = new FixMissingLabelService(vaultAdapter);
  const renameToUidService = new RenameToUidService(vaultAdapter);
  const taskStatusService = new TaskStatusService(
    vaultAdapter,
    new EffortStatusWorkflow(),
    new StatusTimestampService(vaultAdapter),
  );
  // #4272 — `nodeFsAdapter` is the batch-level TripleStoreIndexedFsAdapter
  // (built once in the action handler): the create-instance resolvers below
  // (class label → uid, isDefinedBy → folder, targetRef → frontmatter,
  // templateRef → path) each bottomed out in NodeFsAdapter.findFilesByMetadata
  // — a glob + read + YAML parse of EVERY markdown file per call (11 scans =
  // 183 317 reads for one create-task-instance on a 16 664-file vault). The
  // adapter answers those lookups from an index over the loader's EXPLICIT
  // triples and reads only the files it resolves to.
  populateCliServiceRegistry(serviceRegistry, {
    vaultAdapter: gatedVaultAdapter,
    fsAdapter: gatedFsAdapter,
    genericAssetCreationService,
    archiveAssetService,
    taskStatusService,
    propertyCleanupService,
    fixMissingLabelService,
    renameToUidService,
    folderRepairService,
  });
  // Issue #3258: wire a vault-frontmatter-backed ClassLabelToUidResolver so
  // CLI `apply` emits UID-form `exo__Instance_class` (parity with UI button
  // path, which wires `createObsidianClassLabelResolver(app)`). Without this,
  // label-form `grounding.targetClass` (e.g. `"ems__Task"`) passed through
  // untouched, producing `"[[ems__Task]]"` instead of `"[[1b20a8f0-...]]"` in
  // created frontmatter. Triple-store lookup is insufficient here because
  // NoteToRDFConverter substitutes class-shaped string literals with class
  // IRIs at predicate `exo:Asset_label` (Issue #2782/#2959), so a vault scan
  // by frontmatter is required.
  // RFC 36347daf Phase 3 — wire WorkflowResolver + GroundingLoader so the
  // workflow_transition grounding type resolves the active Workflow from
  // vault ABox (hydrated above into `tripleStore`) and dispatches
  // postActions through CommandResolver.loadGroundingByUid. Mirrors the
  // plugin's `ExocortexPlugin.ts` wiring (`WorkflowResolver(tripleStore)`
  // + `groundingLoader: (uid) => commandResolver.loadGroundingByUid(uid)`).
  // Without these the executor returns the fail-loud "workflow_transition
  // requires WorkflowResolver injection" error from
  // `GroundingExecutor.executeWorkflowTransition`.
  // RFC 78c2b7d0 C4 — read-side value-source for property_set targetValueQuery.
  // The NamedQuery body lives in the asset's ```sparql block, resolved by a
  // triple-store + fs backed resolver (no Obsidian metadataCache in the CLI).
  // Mirrors the plugin wiring (ObsidianQueryBodyResolver) so `apply` and the UI
  // share one read-side path.
  const namedQueryRunner = new NamedQueryRunner(
    new FsQueryBodyResolver(tripleStore, nodeFsAdapter),
    tripleStore,
  );
  const groundingExecutor = new GroundingExecutor(
    nodeFsAdapter,
    gatedFsAdapter,
    serviceRegistry,
    createVaultFrontmatterClassLabelResolver(nodeFsAdapter),
    {
      clock,
      uidGenerator: uidGen,
      workflowResolver,
      groundingLoader: (uid) => resolver.loadGroundingByUid(uid),
      // Subproject 17f58ebe Веха 3 — load an exotemplate__Template asset's body
      // by UID for `body_template` groundings that use `templateRef` (UI/CLI
      // parity, Issue #3417). Mirrors the plugin's templateLoader.
      templateLoader: async (uid) => {
        const path = await nodeFsAdapter.findFileByUID(uid);
        if (!path) return null;
        return stripTemplateFrontmatter(await nodeFsAdapter.readFile(path));
      },
      namedQueryRunner,
      // T1 "Create Instance" (project bbe40f8c) — co-locate new instances in
      // their chosen ontology's folder via `$isDefinedByFolder` (UI/CLI parity,
      // Issue #3417). Mirrors the plugin's createObsidianRefToFolderResolver.
      refToFolder: createVaultFrontmatterRefToFolderResolver(nodeFsAdapter),
      // req c03f9e3e — per-ontology efforts routing: resolve the SECOND hop
      // (area's isDefinedBy ontology → its exo__Ontology_effortsOntology) for the
      // `targetRefProperty` token (UI/CLI parity, Issue #3417). Mirrors the
      // plugin's createObsidianRefToFrontmatterResolver.
      refToFrontmatter: createVaultFrontmatterRefToFrontmatterResolver(nodeFsAdapter),
      // Ticket 534a7a46 — declared-range typing for the scalars create_instance
      // and property_set write (UI/CLI parity, Issue #3417). Source is the same
      // hydrated `tripleStore` this function already hands to WorkflowResolver
      // and NamedQueryRunner; the plugin wires the identical factory over its own
      // store, so `apply` and the button reach one implementation, not two.
      // Without it BOTH paths kept typing by SHAPE while `cli create` /
      // `cli set-property` typed by the declaration (ticket 2227d660).
      // Issue #4603 — the same port tells `property_append` / `property_replace`
      // that a class-ranged property (`exo__Instance_class`) takes REFERENCES,
      // so a bare uid passed to them is written as the link it stands for.
      declaredRanges: createTripleStoreDeclaredRanges(tripleStore),
    },
  );

  const result = await groundingExecutor.execute(
    command.grounding,
    targetIRI,
    vaultRelative,
    userInput,
  );

  if (result.success) {
    // Issue #3906/#3918 — surface the asset(s) this apply created. The grounding
    // executor already tracked the created path(s): a DIRECT create_instance
    // grounding reports its single created path via `result.openPath` (#3906); a
    // `composite` grounding reports its side-effect creations via
    // `result.createdPaths` (#3918, one per create_instance step). Read each
    // created file FRESH from disk (getAbstractFileByPath = statSync,
    // getFrontmatter = readFileSync — no stale index) for its uuid + label.
    const createdPaths: string[] = [];
    if (result.openPath) createdPaths.push(result.openPath);
    if (result.createdPaths) createdPaths.push(...result.createdPaths);
    const created: CreatedAsset[] = [];
    const seen = new Set<string>();
    for (const createdPath of createdPaths) {
      if (seen.has(createdPath)) continue; // dedup (openPath vs createdPaths overlap)
      seen.add(createdPath);
      created.push(buildCreatedAsset(vaultAdapter, createdPath));
    }
    if (!options.json) {
      const msg =
        command.successMessage ??
        `Applied "${command.name}" to "${vaultRelative}".`;
      // Optionally append the (first) created path for convenience (#3906/#3918)
      // — no suffix when the command created nothing, so existing output is
      // unchanged.
      const firstPath = result.openPath ?? result.createdPaths?.[0];
      const suffix = firstPath ? ` → ${firstPath}` : "";
      console.log(`✅ ${msg}${suffix}`);
    }
    return { ok: true, created, executed: true };
  } else {
    console.error(
      `❌ "${command.name}" failed on "${vaultRelative}": ${result.error}`,
    );
    return {
      ok: false,
      created: [],
      executed: true,
      gateRefused: isCreationGateRefusal(result.error),
    };
  }
}

/**
 * RFC 8e83442b (CLI v16) T1.2 / T1.3 / T1.5 / T1.6:
 * `exocortex apply <cmd> [path]` — operation invoker.
 *
 *   <cmd>: UUID of exocmd__Command, or its cliName slug.
 *   [path]: optional vault-relative path; if omitted, read paths from stdin.
 */
export function applyCommand(): Command {
  return new Command("apply")
    .description(
      "Apply an exocmd__Command to one or more vault assets (RFC 8e83442b T1.2). " +
        "Pass a path arg or pipe paths via stdin.",
    )
    .argument("<cmd>", "Command UUID or cliName slug")
    .argument(
      "[path]",
      "Vault-relative path to target asset (omit to read paths from stdin)",
    )
    .option("--vault <path>", "Path to Obsidian vault", process.cwd())
    .option("--dry-run", "Preview without writing")
    .option("--yes", "Skip destructive-command confirmation")
    .option(
      "--input <json>",
      `JSON userInput for a grounding. Value-setting commands need a value key, e.g. set-planned-start / set-scheduled-date: --input '{"value":"<ISO>"}'. A command whose grounding declares its own input key uses THAT key: set-label: --input '{"label":"New label"}' (set-label-keep-alias, which also keeps the previous label as an alias, takes the same key). Asset-reference inputs (set-parent: --input '{"parent":"<uid>"}'; set-blocker: --input '{"blocker":"<uid>"}'; set-ontology: --input '{"ontology":"<uid>"}') take a BARE uid; a copied [[uid]] or [[uid|alias]] is accepted and unwrapped, anything else that still looks like a link is refused. The required key is named in the error if omitted.`,
    )
    .option(
      "--seed <uuid>",
      "Deterministic UID seed for test/replay (uses seededUidGenerator)",
    )
    .option(
      "--frozen-clock <iso>",
      "Freeze clock to ISO timestamp for test/replay (uses frozenClock)",
    )
    .option(
      "--json",
      "Emit a machine-readable JSON result ({command,target,created:[{uuid,path,label}]}) instead of human-readable output",
    )
    .option(
      "--use-cache",
      "Use the persistent triple cache (hit / delta / rebuild) instead of a full vault parse; a mutation is picked up by the NEXT --use-cache process as a delta unless --write-through is also given",
    )
    .option(
      "--write-through",
      "With --use-cache: after a grounding executed, fold the mutation into the persistent cache in this process, so the next --use-cache process is a plain hit (the delta is paid by this writer instead of the next reader). Refused without --use-cache",
    )
    .action(
      async (
        cmdArg: string,
        pathArg: string | undefined,
        options: ApplyOptions,
      ) => {
        ErrorHandler.setFormat("text" as OutputFormat);

        // #4264 — refused before anything is read or written: without
        // --use-cache there is no loaded cache state to write through to.
        if (options.writeThrough && !options.useCache) {
          process.stderr.write(
            "❌ --write-through requires --use-cache (there is no cache to write through to without it); nothing was applied\n",
          );
          process.exit(ExitCodes.INVALID_ARGUMENTS);
          return;
        }

        try {
          const vaultPath = resolve(options.vault);
          if (!existsSync(vaultPath)) {
            throw new VaultNotFoundError(vaultPath);
          }
          registerOrderSpecFromVault(vaultPath);

          // Derive clock + UID generator ONCE for the whole apply invocation.
          // Multi-target stdin pipelines reuse the same generator so that
          // `seededUidGenerator`'s internal counter increments across targets
          // instead of restarting at 0 per file.
          const clock: IClock = options.frozenClock
            ? frozenClock(options.frozenClock)
            : liveClock();
          const uidGen: IUidGenerator = options.seed
            ? seededUidGenerator(options.seed)
            : liveUidGenerator();

          // Build triple store once for the whole batch. #4264: through the
          // shared loader — without --use-cache this is the same
          // `new NoteToRDFConverter(new FileSystemVaultAdapter(vaultPath))
          // .convertVault()` as before (no cache read, no cache write); with it
          // the per-file cache (hit / delta / rebuild). The loader's
          // CacheManager is kept for the write-through after the loop.
          const useCacheEffective = options.useCache ?? false;
          const loaded = await loadVaultTriples(vaultPath, {
            useCache: useCacheEffective,
          });
          if (useCacheEffective) {
            process.stderr.write(`${cacheLoadNotice(loaded)}\n`);
          }
          // #4274 — the files the loader dropped, on STDERR (stdout stays one
          // document under --json). Same text as `query` (req 81cd5d1f).
          const skippedNotice = skippedFilesNotice(loaded);
          if (skippedNotice !== null) {
            process.stderr.write(`${skippedNotice}\n`);
          }
          const tripleStore = new InMemoryTripleStore();
          await tripleStore.addAll(loaded.triples);
          // #4272 — one index-backed fs adapter for the whole batch, fed the
          // loader's EXPLICIT triples (the store above also holds the inferred
          // layer in its default graph) and the files the loader committed no
          // triples for (see TripleStoreIndexedFsAdapter).
          const nodeFsAdapter = new TripleStoreIndexedFsAdapter(vaultPath, {
            explicitTriples: loaded.triples.slice(0, loaded.explicitCount),
            zeroTriplePaths: loaded.zeroTriplePaths,
          });

          // RFC 36347daf Phase 3 — construct WorkflowResolver once for the whole
          // batch so its per-class cache survives across stdin-piped targets
          // (mirrors the rationale documented for `clock` / `uidGen` threading).
          const workflowResolver = new WorkflowResolver(tripleStore);

          // Resolve cmdArg → UUID
          let commandUid: string;
          if (UUID_RE.test(cmdArg)) {
            commandUid = cmdArg;
          } else {
            const resolved = await resolveSlugToUuid(tripleStore, cmdArg);
            if (!resolved) {
              console.error(
                `❌ No command found with UUID or cliName "${cmdArg}".`,
              );
              process.exit(ExitCodes.FILE_NOT_FOUND);
            }
            commandUid = resolved;
          }

          // Build target list
          let targets: string[];
          if (pathArg) {
            targets = [pathArg];
          } else {
            targets = await readStdinLines();
            if (targets.length === 0) {
              throw new InvalidArgumentsError(
                "No target path provided and stdin is empty.",
                "exocortex apply <uuid> <path>  OR  exocortex find ... | exocortex apply <uuid>",
              );
            }
          }

          // Continue-on-error semantics
          let successCount = 0;
          let failCount = 0;
          // #4264 — did ANY target reach grounding execution (and so possibly
          // write)? Drives the write-through below.
          let anyExecuted = false;
          // req f5b79260 — did a creation rule refuse any target?
          let anyGateRefused = false;
          // Issue #3906 — aggregate the assets created across all targets for
          // the `--json` envelope.
          const allCreated: CreatedAsset[] = [];
          for (const target of targets) {
            // #4274 — a target the loader dropped has no triples, so its
            // precondition reads nothing; say so BEFORE the refusal it causes.
            const targetNotice = targetSkippedNotice(
              loaded,
              relative(vaultPath, resolve(vaultPath, target)),
            );
            if (targetNotice !== null) {
              process.stderr.write(`${targetNotice}\n`);
            }
            const targetResult = await executeOnTarget(
              vaultPath,
              tripleStore,
              workflowResolver,
              nodeFsAdapter,
              commandUid,
              target,
              options,
              clock,
              uidGen,
            );
            if (targetResult.ok) successCount++;
            else failCount++;
            if (targetResult.executed) anyExecuted = true;
            if (targetResult.gateRefused) anyGateRefused = true;
            allCreated.push(...targetResult.created);
          }

          // #4264 — write-through (opt-in, --write-through): once ANY target's
          // grounding executed (a dry-run and a refused precondition never do),
          // whatever it wrote is folded into the persisted cache — a failed composite may have
          // landed part of its files, so success is not the criterion (review
          // of 1e8e8204, L1). Only the changed files + their referrers are
          // re-parsed; a rebuild-class change is left to the next reader.
          // Best-effort by construction: `writeThroughCache` never throws, so
          // the exit code and the stdout envelope below do not depend on it —
          // the mutation is already on disk, and a cache that could not be
          // persisted is simply refreshed by the next --use-cache process.
          // (`--dry-run` never executes a grounding, so `anyExecuted` covers it.)
          // Without --write-through the cache file is not touched by this
          // process at all: the next --use-cache reader folds the change in as
          // its own delta (the default — decision ae0b4fce, numbers in #4264).
          if (
            useCacheEffective &&
            options.writeThrough &&
            anyExecuted &&
            loaded.cacheManager
          ) {
            const outcome = await writeThroughCache(loaded.cacheManager);
            process.stderr.write(`${writeThroughNotice(outcome)}\n`);
          }

          // Issue #3906 — in --json mode the multi-target summary is suppressed
          // so stdout stays a single valid JSON document.
          if (targets.length > 1 && !options.json) {
            console.log(
              `\n📊 Applied to ${successCount}/${targets.length} target(s) (${failCount} failed).`,
            );
          }

          // Issue #3906 — emit the machine-readable envelope once for the whole
          // invocation (after the loop, before the exit-code decision, so a
          // partially-failing run still reports what it created + exits non-zero).
          if (options.json) {
            const envelope: Record<string, unknown> = {
              command: cmdArg,
              created: allCreated,
            };
            // `target` (singular) for a single explicit path arg; `targets`
            // (array) for a stdin-piped batch — matches the issue's example.
            if (pathArg) envelope.target = pathArg;
            else envelope.targets = targets;
            process.stdout.write(JSON.stringify(envelope) + "\n");
          }

          if (failCount > 0) {
            // req f5b79260 — a creation-rule refusal is a PERMISSION outcome
            // (4), the same code `create` exits with; it wins over the generic
            // OPERATION_FAILED so a caller can tell "the rule said no" from
            // "the command broke".
            process.exit(
              anyGateRefused
                ? ExitCodes.PERMISSION_DENIED
                : ExitCodes.OPERATION_FAILED,
            );
          }
        } catch (error) {
          ErrorHandler.handle(error as Error);
          process.exit(ExitCodes.OPERATION_FAILED);
        }
      },
    );
}
