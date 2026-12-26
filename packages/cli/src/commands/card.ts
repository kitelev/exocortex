import { Command } from "commander";
import { existsSync } from "fs";
import { resolve, relative, isAbsolute, sep as pathSep } from "path";
import * as yaml from "js-yaml";
import {
  InMemoryTripleStore,
  Literal,
  FolderRepairService,
  CommandResolver,
  NullLogger,
  PropertyDefinitionIndex,
  computePropertyDisplayLabels,
  resolveCommandButtonSet,
  groupCommandButtons,
  matchFrontmatterBlock,
  vaultPathToIRI,
  liveClock,
  collectAssetRelations,
  buildAssetRelationsView,
  ExoLayoutRepository,
  LayoutSelector,
  NamedQueryRunner,
  WikiLinkHelpers,
  DomainIRI,
  iriToVaultPath,
  labelToSymbolicIRI,
  symbolicIriToPropertyKey,
  formatAggregateSkipNotice,
  Namespace,
  type AssetRelationsPort,
  type AssetRelationsView,
  type LayoutBlock,
  type RelationRowContext,
  type CommandButton,
  type ExoQLEvalResult,
  type GroundingDefinition,
  type IClock,
  type IFile,
} from "@kitelev/exocortex-core";
import { ErrorHandler, type OutputFormat } from "../utils/ErrorHandler.js";
import {
  DuplicateAssetUidError,
  InvalidOptionValueError,
  TargetNotFoundError,
  TargetOutsideVaultError,
  VaultNotFoundError,
} from "../utils/errors/index.js";
import { ExitCodes } from "../utils/ExitCodes.js";
import { nonAssetFileReason } from "../utils/assetTargetFile.js";
import { FileSystemVaultAdapter } from "../adapters/FileSystemVaultAdapter.js";
import { FsVaultMetadataAdapter } from "../adapters/FsVaultMetadataAdapter.js";
import { createIsInWrongFolderHostFunction } from "../precondition/createIsInWrongFolderHostFunction.js";
import { createHasEmptyPropertiesHostFunction } from "../precondition/createHasEmptyPropertiesHostFunction.js";
import { StderrLogger } from "../infrastructure/StderrLogger";
import {
  loadVaultTriples,
  cacheLoadNotice,
  skippedFilesNotice,
  targetSkippedNotice,
} from "../cache/loadVaultTriples.js";
import { createDisplayNameComputer } from "./resolve-display-name.js";
import { FsQueryBodyResolver } from "../services/FsQueryBodyResolver.js";
import { NodeFsAdapter } from "../adapters/NodeFsAdapter.js";
import { isDestructive } from "./apply.js";

/**
 * `card <target>` — req 5a88440e-012d-4b71-826a-95953b6f0aa0 (RFC 40ada8af, slice 1, AC4).
 *
 * An asset's card as ONE document: the asset (uid, path, displayName, classes), every
 * frontmatter property (display label, service flag, values by kind), the start of the body,
 * and the command buttons grouped by category with the flags a client needs to run them
 * (`destructive`, `confirmMessage`, `needsInput`).
 *
 * Assembled from what already exists, so no part of it is a second implementation:
 *  - the button set is core's `resolveCommandButtonSet` (the one `resolve-buttons` prints),
 *    grouped by core's `groupCommandButtons` (req e11cfb66);
 *  - property labels are core's `computePropertyDisplayLabels` over a
 *    `PropertyDefinitionIndex` of the vault (req ee3720e1);
 *  - every displayName (the asset's and each link target's) is `resolve-display-name`'s
 *    computation (`createDisplayNameComputer`, req f17f7c57);
 *  - `destructive` is `apply`'s own `isDestructive` — the predicate that makes `apply`
 *    refuse without `--yes`;
 *  - `relations` is core's `buildAssetRelationsView` (req 66b5d674, RFC 40ac205a phase 2):
 *    `collectAssetRelations`, `ExoLayoutRepository` + `LayoutSelector` and the query-table
 *    rows of the named-query runner, all over the same loaded graph (req 48009c63 rules);
 *  - `queries` (`--query`, req ab30f4c5) are rows of the same named-query runner over the same
 *    explicit graph, with every cell in the shape of a property value.
 *
 * ⛔ ONE graph load per call (requirement item 10): the vault graph is loaded by the shared
 * `loadVaultTriples` exactly once and every block reads that store. The frontmatter walk the
 * display-name spec scan and the property-definition index need runs inside ONE
 * `withFrontmatterSnapshot` scope, so each file's frontmatter is read once per call.
 *
 * Read-only: nothing in the vault is written.
 */

/**
 * The keys whose `service` flag is `true` (requirement item 5). A list in code — a named
 * debt until a "service" flag exists in the graph (RFC 40ada8af v2).
 */
export const SERVICE_PROPERTY_KEYS: readonly string[] = Object.freeze([
  "exo__Asset_uid",
  "exo__Instance_class",
  "exo__Asset_isDefinedBy",
  "exo__Asset_createdAt",
  "exo__Asset_updatedAt",
  "exo__Asset_createdBy",
  "aliases",
]);

/** Default of `--body-chars`. */
export const DEFAULT_BODY_CHARS = 500;

const UUID_ARG_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An ISO 8601 date or date-time as written in the file: `YYYY-MM-DD`, optionally `T`, hours
 * and minutes, seconds with a fraction, a zone (requirement item 5, `kind: "date"`).
 */
const ISO_DATE_TEXT_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/;

/** The whole value is one wikilink, with or without a display alias. */
const WIKILINK_RE = /^\[\[([^\]|]+)(?:\|([^\]]*))?\]\]$/;

export interface CardValue {
  kind: "text" | "date" | "link";
  text: string;
  uid: string | null;
  path: string | null;
}

export interface CardProperty {
  key: string;
  label: string;
  service: boolean;
  values: CardValue[];
}

/**
 * One field of a command's input form (req fec5d5b6 item 2): a fixed shape — every key is
 * always present, absent schema facts are `null`.
 */
export interface CardInputField {
  /** The schema property key — the key `apply --input` expects. */
  name: string;
  /** The form field type the resolver projects (`text`, `assetRef`, `integer`, …), or `null`. */
  type: string | null;
  /** The property's `title`, otherwise `name`. */
  label: string;
  /** Listed in the schema's `required` array. */
  required: boolean;
  /** The static prefill as text, or `null`. */
  defaultValue: string | null;
  /** The class a reference picker offers instances of, or `null`. */
  targetClassUid: string | null;
}

export interface CardButton {
  id: string;
  label: string;
  cliName: string | null;
  destructive: boolean;
  confirmMessage: string | null;
  needsInput: boolean;
  inputFields: CardInputField[];
}

export interface CardHiddenButton extends CardButton {
  category: string | null;
  reason: "precondition-false";
}

/** req ab30f4c5 — the rows of one `--query`, every cell in the shape of a property value. */
export interface CardQuery {
  uid: string;
  /** The projected variables in the order the query declares them. */
  columns: string[];
  /** Every row has every column; an unbound one is `null`. */
  rows: Array<Record<string, CardValue | null>>;
  /** Why the query gave no rows; absent when it ran. */
  problem?: string;
}

export interface AssetCard {
  asset: {
    uid: string | null;
    path: string;
    displayName: string;
    classes: string[];
  };
  properties: CardProperty[];
  body: { text: string; truncated: boolean; length: number };
  buttons: {
    groups: Array<{ category: string; title: string; buttons: CardButton[] }>;
    hidden: CardHiddenButton[];
  };
  /** req 66b5d674 — the asset's relations by its Layout (the core's `buildAssetRelationsView`). */
  relations: AssetRelationsView;
  /** req ab30f4c5 — one entry per `--query`, in flag order; absent without the flag. */
  queries?: CardQuery[];
}

export interface BuildCardOptions {
  /** `--body-chars` (default {@link DEFAULT_BODY_CHARS}). */
  bodyChars?: number;
  /** `--show-hidden`: fill `buttons.hidden`. */
  showHidden?: boolean;
  /** `--use-cache`: load the graph from the persistent cache (read-only). */
  useCache?: boolean;
  /** `--query` (req ab30f4c5): uids of the `query__NamedQuery` assets to run for the target. */
  queries?: readonly string[];
  /** Receives the stderr notices (cache mode, skipped files, skipped target). */
  log?: (line: string) => void;
  clock?: IClock;
}

/**
 * Parse `--body-chars`: an integer ≥ 0, written as decimal digits; anything else is a refusal
 * (requirement item 6).
 */
export function parseBodyChars(raw: string | number | undefined): number {
  if (raw === undefined) return DEFAULT_BODY_CHARS;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new InvalidOptionValueError(
      `Invalid --body-chars: ${String(raw)} (expected an integer ≥ 0)`,
    );
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n)) {
    throw new InvalidOptionValueError(
      `Invalid --body-chars: ${String(raw)} (expected an integer ≥ 0)`,
    );
  }
  return n;
}

/**
 * The start of a note body: everything after the closing frontmatter line, without leading
 * empty lines, cut to at most `n` Unicode code points — never inside a surrogate pair.
 */
export function cardBody(
  content: string,
  n: number,
): { text: string; truncated: boolean; length: number } {
  const block = matchFrontmatterBlock(content);
  const after = block ? content.slice(block.blockEnd) : content;
  const body = after.replace(/^(?:[ \t]*(?:\r\n|\n|\r))+/, "");
  const codePoints = Array.from(body);
  const length = codePoints.length;
  const text = codePoints.slice(0, n).join("");
  return { text, truncated: length > n, length };
}

/** Parse a frontmatter block with `schema`, duplicate keys last-wins (as the shared reader). */
function loadBlock(blockBody: string, schema: yaml.Schema): unknown {
  try {
    return yaml.load(blockBody, { schema });
  } catch {
    try {
      return yaml.load(blockBody, { json: true, schema });
    } catch {
      return null;
    }
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/** Text of a scalar as written in the file (the failsafe parse), else a fallback. */
function scalarText(typed: unknown, written: unknown): string {
  if (typeof written === "string") return written;
  if (typed instanceof Date) return typed.toISOString();
  return typed === null || typed === undefined ? "" : String(typed);
}

interface ValueContext {
  resolveLink: (linkpath: string) => { path: string; uid: string | null; displayName: string } | null;
}

function cardValue(typed: unknown, written: unknown, ctx: ValueContext): CardValue {
  if (Array.isArray(typed) || isPlainObject(typed)) {
    return { kind: "text", text: JSON.stringify(typed), uid: null, path: null };
  }
  const text = scalarText(typed, written);
  const link = WIKILINK_RE.exec(text.trim());
  if (link) {
    const inner = link[1].trim();
    const alias = link[2];
    const target = ctx.resolveLink(inner);
    if (target) {
      return { kind: "link", text: target.displayName, uid: target.uid, path: target.path };
    }
    return {
      kind: "link",
      text: alias !== undefined && alias.trim() !== "" ? alias : inner,
      uid: null,
      path: null,
    };
  }
  if (ISO_DATE_TEXT_RE.test(text)) {
    return { kind: "date", text, uid: null, path: null };
  }
  return { kind: "text", text, uid: null, path: null };
}

/** The `values` of one property (requirement item 5). */
function cardValues(typed: unknown, written: unknown, ctx: ValueContext): CardValue[] {
  if (typed === null || typed === undefined || typed === "") return [];
  if (Array.isArray(typed)) {
    const writtenList = Array.isArray(written) ? written : [];
    return typed.map((item, i) => cardValue(item, writtenList[i], ctx));
  }
  return [cardValue(typed, written, ctx)];
}

/**
 * Resolve `<target>` (a vault-relative path, or a 36-character uid) to a vault-relative path.
 * A uid names the ONE file whose `exo__Asset_uid` equals it.
 */
function resolveTarget(
  resolvedVault: string,
  vaultAdapter: FileSystemVaultAdapter,
  targetArg: string,
): string {
  if (UUID_ARG_RE.test(targetArg)) {
    // Case-insensitive on both sides, as `resolve` compares a declared uid.
    const wanted = targetArg.toLowerCase();
    const hits: string[] = [];
    for (const file of vaultAdapter.getAllFiles()) {
      const fm = vaultAdapter.getFrontmatter(file) as Record<string, unknown> | null;
      const uid = fm?.["exo__Asset_uid"];
      if (typeof uid === "string" && uid.trim().toLowerCase() === wanted) hits.push(file.path);
    }
    if (hits.length === 0) {
      throw new Error(`No asset with exo__Asset_uid ${targetArg} in the vault`);
    }
    if (hits.length > 1) {
      throw new DuplicateAssetUidError(targetArg, hits);
    }
    return hits[0];
  }

  const targetPath = resolve(resolvedVault, targetArg);
  if (!existsSync(targetPath)) {
    throw new TargetNotFoundError(targetArg);
  }
  const vaultRelative = relative(resolvedVault, targetPath);
  if (
    vaultRelative === ".." ||
    vaultRelative.startsWith(`..${pathSep}`) ||
    isAbsolute(vaultRelative)
  ) {
    throw new TargetOutsideVaultError(targetArg, resolvedVault);
  }
  // A folder is not an asset: refused as a missing target (requirement item 12), not an empty card.
  const node = vaultAdapter.getAbstractFileByPath(vaultRelative);
  if (node === null || !("basename" in node)) {
    throw new TargetNotFoundError(targetArg, "not a file");
  }
  // Bug 8898e792 — a non-.md file and a link to a file are not assets either.
  const nonAsset = nonAssetFileReason(vaultAdapter, resolvedVault, vaultRelative);
  if (nonAsset !== null) {
    throw new TargetNotFoundError(targetArg, nonAsset);
  }
  return vaultRelative;
}

/**
 * Build the card of one asset — the core of the `card` command, exported for
 * production-shape testing (real vault, real loader, real core computations).
 */
export async function buildCard(
  vaultPath: string,
  targetArg: string,
  options: BuildCardOptions = {},
): Promise<AssetCard> {
  const bodyChars = options.bodyChars ?? DEFAULT_BODY_CHARS;
  if (!Number.isSafeInteger(bodyChars) || bodyChars < 0) {
    throw new InvalidOptionValueError(`Invalid --body-chars: ${bodyChars} (expected an integer ≥ 0)`);
  }
  const queryUids = options.queries ?? [];
  for (const uid of queryUids) {
    if (!UUID_ARG_RE.test(uid)) {
      throw new InvalidOptionValueError(`Invalid --query: ${uid} (expected the 36-character uid of a named query)`);
    }
  }
  const resolvedVault = resolve(vaultPath);
  if (!existsSync(resolvedVault)) {
    throw new VaultNotFoundError(resolvedVault);
  }
  const vaultAdapter = new FileSystemVaultAdapter(resolvedVault);

  return vaultAdapter.withFrontmatterSnapshot(async () => {
    const vaultRelative = resolveTarget(resolvedVault, vaultAdapter, targetArg);

    // ── the ONE graph load (requirement items 10, 11) ──
    const useCache = options.useCache ?? false;
    const loaded = await loadVaultTriples(resolvedVault, { useCache, vaultAdapter });
    if (useCache) options.log?.(cacheLoadNotice(loaded));
    const skippedNotice = skippedFilesNotice(loaded);
    if (skippedNotice !== null) options.log?.(skippedNotice);
    const targetNotice = targetSkippedNotice(loaded, vaultRelative);
    if (targetNotice !== null) options.log?.(targetNotice);
    // The store is filled in two steps: the relations (req 66b5d674) read the EXPLICIT graph,
    // so they are computed after the first step. A cache built by `index` also carries an
    // inferred layer (prototype inheritance); query blocks and reified relations over it would
    // make the output depend on --use-cache (item 8). The second step adds that layer for the
    // buttons — the same store a one-step fill gives (same triples, same order; `addAll`
    // clears the store's query cache), without a second copy of the graph.
    const explicitTriples = loaded.triples.slice(0, loaded.explicitCount);
    const tripleStore = new InMemoryTripleStore();
    await tripleStore.addAll(explicitTriples);

    // ── relations (req 66b5d674) — over the graph loaded above, in this process ──
    const relations = await buildCardRelations({
      resolvedVault,
      vaultAdapter,
      vaultRelative,
      tripleStore,
      explicitTriples,
    });
    // ── named queries (req ab30f4c5) — before the inferred layer is added, as the relations ──
    const queryResults = await runCardQueries(queryUids, {
      resolvedVault,
      vaultRelative,
      tripleStore,
      log: options.log,
    });
    if (loaded.explicitCount < loaded.triples.length) {
      await tripleStore.addAll(loaded.triples.slice(loaded.explicitCount));
    }

    // ── buttons (requirement items 7-9) ──
    const set = await resolveCommandButtonSet({
      tripleStore,
      vault: vaultAdapter,
      targetPath: vaultRelative,
      hostFunctions: {
        isInWrongFolder: createIsInWrongFolderHostFunction(
          vaultAdapter,
          new FolderRepairService(vaultAdapter),
        ),
        hasObsoleteProperties: createHasEmptyPropertiesHostFunction(vaultAdapter),
      },
      clock: options.clock ?? liveClock(),
      logger: StderrLogger,
    });
    // The command definitions core resolved the set from: the same resolver call over the
    // same store and the same inputs (`set.classes`, `set.prototype`), read for the flags the
    // button set does not carry.
    // NullLogger: core's call above already printed the resolver's diagnostics once.
    const resolved = await new CommandResolver(tripleStore, NullLogger).resolveForAssetMulti(
      vaultPathToIRI(vaultRelative),
      set.classes,
      set.prototype ?? undefined,
    );
    const definitionById = new Map(resolved.map((rc) => [rc.command.id, rc.command]));
    const toCardButton = async (b: CommandButton): Promise<CardButton> => {
      const def = definitionById.get(b.id);
      const inputFields = cardInputFields(def?.grounding);
      return {
        id: b.id,
        label: b.label,
        cliName: b.cliName,
        destructive: await isDestructive(tripleStore, b.id),
        confirmMessage: def?.confirmMessage ?? null,
        needsInput: inputFields.length > 0,
        inputFields,
      };
    };
    const groups = [];
    for (const g of groupCommandButtons(set.visible)) {
      const buttons: CardButton[] = [];
      for (const b of g.buttons) buttons.push(await toCardButton(b));
      groups.push({ category: g.category, title: g.title, buttons });
    }
    const hidden: CardHiddenButton[] = [];
    if (options.showHidden) {
      for (const b of set.hidden) {
        hidden.push({
          ...(await toCardButton(b)),
          category: b.category,
          reason: "precondition-false",
        });
      }
    }

    // ── names (requirement items 4, 5) ──
    const displayNameOf = createDisplayNameComputer(vaultAdapter);
    const definitions = PropertyDefinitionIndex.fromFrontmatters(
      new FsVaultMetadataAdapter(vaultAdapter).listFrontmatter(),
    );
    // Link resolution: the one the graph is built with (the converter's
    // `getFirstLinkpathDest(target, sourcePath)`).
    const resolveLink = (linkpath: string): { path: string; uid: string | null; displayName: string } | null => {
      const file = vaultAdapter.getFirstLinkpathDest(linkpath, vaultRelative);
      if (!file) return null;
      const named = displayNameOf(file.path);
      return { path: file.path, uid: named.uid, displayName: named.displayName };
    };

    // ── the target's own frontmatter, typed and as written ──
    const node = vaultAdapter.getAbstractFileByPath(vaultRelative);
    const file = node !== null && "basename" in node ? (node as IFile) : null;
    const typedFm = ((file ? vaultAdapter.getFrontmatter(file) : null) ?? {}) as Record<
      string,
      unknown
    >;
    // Through the adapter (no existsSync-then-readFileSync pair here — js/file-system-race).
    const content = file ? await vaultAdapter.read(file) : "";
    const block = matchFrontmatterBlock(content);
    const writtenLoaded = block ? loadBlock(block.body, yaml.FAILSAFE_SCHEMA) : null;
    const writtenFm = isPlainObject(writtenLoaded) ? writtenLoaded : {};

    const keys = Object.keys(typedFm);
    const labels = computePropertyDisplayLabels(keys, definitions);
    const ctx: ValueContext = { resolveLink };
    const properties: CardProperty[] = keys.map((key) => ({
      key,
      label: labels.get(key) ?? key,
      service: SERVICE_PROPERTY_KEYS.includes(key),
      values: cardValues(typedFm[key], writtenFm[key], ctx),
    }));

    // classes: the class label when the reference resolves, else the reference text as written.
    const classTyped = typedFm["exo__Instance_class"];
    const classWritten = writtenFm["exo__Instance_class"];
    const classItems: Array<[unknown, unknown]> = Array.isArray(classTyped)
      ? classTyped.map((v, i) => [v, Array.isArray(classWritten) ? classWritten[i] : undefined])
      : classTyped === null || classTyped === undefined || classTyped === ""
        ? []
        : [[classTyped, classWritten]];
    const classes = classItems.map(([typed, written]) => {
      const text = scalarText(typed, written);
      const link = WIKILINK_RE.exec(text.trim());
      const linkpath = link ? link[1].trim() : text.trim();
      const classFile = linkpath ? vaultAdapter.getFirstLinkpathDest(linkpath, vaultRelative) : null;
      const classFm = classFile
        ? (vaultAdapter.getFrontmatter(classFile) as Record<string, unknown> | null)
        : null;
      const label = classFm?.["exo__Asset_label"];
      return typeof label === "string" && label.trim() !== "" ? label.trim() : text;
    });


    const self = displayNameOf(vaultRelative);
    const rawUid = typedFm["exo__Asset_uid"];

    return {
      asset: {
        uid: typeof rawUid === "string" && rawUid.trim() ? rawUid.trim() : null,
        path: vaultRelative,
        displayName: self.displayName,
        classes,
      },
      properties,
      body: cardBody(content, bodyChars),
      buttons: { groups, hidden },
      relations,
      ...(queryUids.length > 0
        ? {
            queries: cardQueries(queryResults, {
              writtenDates: writtenDatesOf(typedFm, writtenFm),
              symbolicPaths: symbolicPathsOf(
                explicitTriples,
                vaultAdapter.getAllFiles(),
                linkedFilesOf(typedFm, (linkpath) => vaultAdapter.getFirstLinkpathDest(linkpath, vaultRelative)),
                (file) => vaultAdapter.getFrontmatter(file)?.["exo__Asset_label"],
              ),
              assetAt: (path) => {
                const target = vaultAdapter.getAbstractFileByPath(path);
                if (target === null || !("basename" in target)) return null;
                const named = displayNameOf(path);
                return { uid: named.uid, displayName: named.displayName };
              },
            }),
          }
        : {}),
    };
  });
}

type QueryOutcome = { uid: string; result: ExoQLEvalResult | null } | { uid: string; problem: string };

/**
 * req ab30f4c5 — run every `--query` for the target over the explicit graph the card loaded.
 * A failure is that query's own `problem`: the card is printed whatever a query does.
 */
async function runCardQueries(
  uids: readonly string[],
  input: {
    resolvedVault: string;
    vaultRelative: string;
    tripleStore: InMemoryTripleStore;
    log?: (line: string) => void;
  },
): Promise<QueryOutcome[]> {
  const outcomes: QueryOutcome[] = [];
  if (uids.length === 0) return outcomes;
  const runner = new NamedQueryRunner(
    new FsQueryBodyResolver(input.tripleStore, new NodeFsAdapter(input.resolvedVault)),
    input.tripleStore,
  );
  for (const uid of uids) {
    try {
      const result = await runner.run(
        uid,
        { currentAsset: vaultPathToIRI(input.vaultRelative) },
        { refuseUnsetTokens: true },
      );
      if (result?.kind === "select") {
        const notice = formatAggregateSkipNotice(result.aggregateSkips);
        if (notice !== null) input.log?.(notice);
      }
      outcomes.push({ uid, result });
    } catch (error) {
      outcomes.push({ uid, problem: error instanceof Error ? error.message : String(error) });
    }
  }
  return outcomes;
}

interface CellContext {
  /** A date as the graph holds it → the text the target's own frontmatter writes it with. */
  writtenDates: ReadonlyMap<string, string>;
  /** Symbolic IRI → path of the asset it names. */
  symbolicPaths: ReadonlyMap<string, string>;
  assetAt: (path: string) => { uid: string | null; displayName: string } | null;
}

function cardQueries(outcomes: readonly QueryOutcome[], ctx: CellContext): CardQuery[] {
  return outcomes.map((outcome): CardQuery => {
    const refused = (problem: string): CardQuery => ({ uid: outcome.uid, columns: [], rows: [], problem });
    if ("problem" in outcome) return refused(outcome.problem);
    const { result } = outcome;
    if (result === null) return refused("query not found");
    if (result.kind !== "select") return refused(`not a SELECT: ${result.kind}`);
    const columns = [...result.variables];
    const rows = result.rows.map((row) =>
      Object.fromEntries(columns.map((column) => [column, cellValue(row.get(column), ctx)])),
    );
    return { uid: outcome.uid, columns, rows };
  });
}

/** One bound term as a property value of the card; an unbound one is `null`. */
function cellValue(term: unknown, ctx: CellContext): CardValue | null {
  if (term === undefined || term === null) return null;
  if (term instanceof DomainIRI) {
    const path = iriToVaultPath(term.value) ?? ctx.symbolicPaths.get(term.value) ?? null;
    const asset = path === null ? null : ctx.assetAt(path);
    if (path !== null && asset !== null) {
      return { kind: "link", text: asset.displayName, uid: asset.uid, path };
    }
    const name = path === null ? symbolicIriToPropertyKey(term.value) : iriLinkText(path);
    return { kind: name === null ? "text" : "link", text: name ?? term.value, uid: null, path: null };
  }
  // A value the query computes comes back as a JS primitive, a stored one as a Literal. The
  // converter keeps a link it could not resolve from its own note as the text `[[…]]`: the
  // property rule prints it as an absent target. ⛔ Not resolved again: from the folder of the
  // card's asset a relative link of another note would name a different file.
  const held = term instanceof Literal ? term.value : String(term);
  const text = ctx.writtenDates.get(held) ?? held;
  return cardValue(text, text, { resolveLink: () => null });
}

/** The link text of a target that is not in the vault: its file name without `.md`. */
function iriLinkText(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "");
}

/** Every item of every frontmatter value with its text as written in the file. */
function writtenItems(
  typedFm: Record<string, unknown>,
  writtenFm: Record<string, unknown>,
): Array<[unknown, unknown]> {
  return Object.entries(typedFm).flatMap(([key, typed]): Array<[unknown, unknown]> => {
    const written = writtenFm[key];
    if (!Array.isArray(typed)) return [[typed, written]];
    return typed.map((item, i) => [item, Array.isArray(written) ? written[i] : undefined]);
  });
}

/**
 * The YAML timestamps of the target's own frontmatter: the text the graph holds → the text of
 * the file. The converter writes a timestamp with `toISOString`, so a date-time without a zone
 * gets a `Z` and a plain date gets a time the file does not have. A moment the file writes in two
 * ways has no single text and stays in the graph's form. ⛔ Keyed by the graph's text, not by
 * moment: `new Date` reads a quoted date-time without a zone in the local zone, and it would
 * collide with another key's timestamp. A quoted date is text in the graph too.
 */
function writtenDatesOf(
  typedFm: Record<string, unknown>,
  writtenFm: Record<string, unknown>,
): Map<string, string> {
  const texts = new Map<string, Set<string>>();
  for (const [value, written] of writtenItems(typedFm, writtenFm)) {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) continue;
    const held = value.toISOString();
    texts.set(held, (texts.get(held) ?? new Set<string>()).add(scalarText(value, written)));
  }
  return new Map([...texts].filter(([, t]) => t.size === 1).map(([held, t]) => [held, [...t][0]]));
}

/** The files the target's own frontmatter links to, in file order. */
function linkedFilesOf(
  typedFm: Record<string, unknown>,
  resolveFile: (linkpath: string) => IFile | null,
): IFile[] {
  return Object.values(typedFm)
    .flatMap(stringValues)
    .flatMap((value) => {
      const link = WIKILINK_RE.exec(value.trim());
      const file = link ? resolveFile(link[1].trim()) : null;
      return file ? [file] : [];
    });
}

/**
 * Symbolic IRI → vault path. The converter names an asset by such an IRI when its label — or, for
 * a link written `[[prefix__Name]]`, its file name — is a `prefix__Name`; two assets can share
 * one. First the files the target itself links to (their links are resolved exactly), then every
 * label of the graph, then every file name; within a step the first path in path order.
 */
function symbolicPathsOf(
  explicitTriples: readonly { subject: unknown; predicate: { value: string }; object: unknown }[],
  files: readonly IFile[],
  linked: readonly IFile[],
  labelOf: (file: IFile) => unknown,
): Map<string, string> {
  const labelIri = Namespace.EXO.term("Asset_label").value;
  const byLabel: Array<[string, string]> = [];
  for (const t of explicitTriples) {
    if (t.predicate.value !== labelIri || !(t.object instanceof DomainIRI)) continue;
    const path = t.subject instanceof DomainIRI ? iriToVaultPath(t.subject.value) : null;
    if (path !== null) byLabel.push([t.object.value, path]);
  }
  const named = (name: unknown, file: IFile): Array<[string, string]> => {
    const iri = labelToSymbolicIRI(typeof name === "string" ? name.trim() : null);
    return iri ? [[iri.value, file.path]] : [];
  };
  const inPathOrder = (entries: Array<[string, string]>): Array<[string, string]> =>
    entries.sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0));
  const paths = new Map<string, string>();
  for (const [iri, path] of [
    ...linked.flatMap((file) => [...named(labelOf(file), file), ...named(file.basename, file)]),
    ...inPathOrder(byLabel),
    ...inPathOrder(files.filter((f) => f.path.endsWith(".md")).flatMap((file) => named(file.basename, file))),
  ]) {
    if (!paths.has(iri)) paths.set(iri, path);
  }
  return paths;
}

/** The link target of a reference: `[[a|b]]` → `a`, `[[a#h]]` → `a`, `a` → `a`. */
function linkTarget(ref: string): string {
  const trimmed = ref.trim();
  const inner = trimmed.startsWith("[[") && trimmed.endsWith("]]") ? trimmed.slice(2, -2) : trimmed;
  const pipe = inner.indexOf("|");
  const target = pipe >= 0 ? inner.slice(0, pipe) : inner;
  const hash = target.indexOf("#");
  return (hash >= 0 ? target.slice(0, hash) : target).trim();
}

function stringValues(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string");
  return typeof raw === "string" ? [raw] : [];
}

interface CardRelationsInput {
  resolvedVault: string;
  vaultAdapter: FileSystemVaultAdapter;
  vaultRelative: string;
  tripleStore: InMemoryTripleStore;
  /** The explicit layer of the loaded graph — what each note's own text states. */
  explicitTriples: readonly { subject: unknown; object: unknown }[];
}

/**
 * req 66b5d674 — the target's relations by its Layout. Every rule is the core's
 * (`collectAssetRelations`, `LayoutSelector`, `ExoLayoutRepository`,
 * `buildAssetRelationsView`, req 48009c63); this function only backs their ports with the
 * vault and the graph the card already loaded — no second load, no second process.
 */
async function buildCardRelations(input: CardRelationsInput): Promise<AssetRelationsView> {
  const { vaultAdapter, vaultRelative, tripleStore } = input;
  const fileOf = (path: string): IFile | null => {
    const node = vaultAdapter.getAbstractFileByPath(path);
    return node !== null && "basename" in node ? (node as IFile) : null;
  };
  const frontmatterOf = (path: string): Record<string, unknown> | null => {
    const file = fileOf(path);
    return file ? ((vaultAdapter.getFrontmatter(file) as Record<string, unknown> | null) ?? null) : null;
  };

  // The notes whose OWN triples link to the target: the explicit layer only, so the
  // inferred layer a cache may carry (prototype inheritance) adds no source.
  const targetIris = new Set<string>([new DomainIRI(vaultPathToIRI(vaultRelative)).value]);
  // A `prefix__Name` label — or file name, for a link written `[[prefix__Name]]` — is
  // emitted as the target's symbolic IRI by the converter (dual-IRI).
  const targetLabel = frontmatterOf(vaultRelative)?.["exo__Asset_label"];
  const symbolic = labelToSymbolicIRI(typeof targetLabel === "string" ? targetLabel.trim() : null);
  if (symbolic) targetIris.add(symbolic.value);
  const targetFile = fileOf(vaultRelative);
  const symbolicName = labelToSymbolicIRI(targetFile?.basename ?? null);
  if (symbolicName) targetIris.add(symbolicName.value);
  const sources = new Set<string>();
  for (const t of input.explicitTriples) {
    const object = t.object;
    if (!(object instanceof DomainIRI) || !targetIris.has(object.value)) continue;
    const subject = t.subject;
    if (!(subject instanceof DomainIRI)) continue;
    const path = iriToVaultPath(subject.value);
    if (path !== null && path !== vaultRelative) sources.add(path);
  }
  const backlinks = [...sources];

  const port: AssetRelationsPort = {
    backlinks: (path) => (path === vaultRelative ? backlinks : []),
    file: (path) => {
      const file = fileOf(path);
      return file ? { basename: file.basename } : null;
    },
    frontmatter: frontmatterOf,
  };
  const collected = await collectAssetRelations(
    { path: vaultRelative, basename: targetFile?.basename ?? vaultRelative },
    port,
    { store: tripleStore, notePathToIRI: (p) => new DomainIRI(vaultPathToIRI(p)) },
  );
  // Path order (req 66b5d674 item 5): neither the vault walk (per directory) nor the
  // store's insertion order (a delta cache appends) is path order. Stable: the
  // relations of one source keep their order.
  collected.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // Classes as the plugin reads them: a uid resolves to its asset's label; a reference's
  // direct super classes are its `exo__Class_superClass` values.
  const resolveUid = (uuid: string): string | null => {
    // No alias fallback: the plugin's metadataCache does not resolve by alias either.
    const file = vaultAdapter.getFirstLinkpathDest(uuid, "", { allowAliasFallback: false });
    const label = file ? frontmatterOf(file.path)?.["exo__Asset_label"] : undefined;
    return typeof label === "string" && label.length > 0 ? label : null;
  };
  const context: RelationRowContext = {
    resolveUid,
    superClassesOf: (classRef) => {
      const target = linkTarget(classRef);
      if (!target) return [];
      const file = vaultAdapter.getFirstLinkpathDest(target, "", { allowAliasFallback: false });
      return file ? stringValues(frontmatterOf(file.path)?.["exo__Class_superClass"]) : [];
    },
  };

  const repository = new ExoLayoutRepository({
    getAllMarkdownPaths: () =>
      vaultAdapter
        .getAllFiles()
        .map((f) => f.path)
        .filter((p) => p.endsWith(".md")),
    getFrontmatter: frontmatterOf,
    on: () => () => {},
  });
  repository.initialize();
  const snapshot = repository.getSnapshot();
  repository.dispose();
  const layout = new LayoutSelector({ all: snapshot.layouts }, { resolveUid }).resolve(
    stringValues(frontmatterOf(vaultRelative)?.["exo__Instance_class"]),
  );
  const resolveBlock = (ref: string): LayoutBlock | null => {
    const normalized = WikiLinkHelpers.normalize(ref);
    if (!normalized) return null;
    return snapshot.blocksByUid.get(normalized) ?? snapshot.blocksByLabel.get(normalized) ?? null;
  };

  const bodyResolver = new FsQueryBodyResolver(tripleStore, new NodeFsAdapter(input.resolvedVault));
  const runner = new NamedQueryRunner(bodyResolver, tripleStore);
  return buildAssetRelationsView({
    relations: collected,
    layout,
    resolveBlock,
    context,
    describeAsset: (path) => {
      const file = fileOf(path);
      if (!file) return null;
      return { metadata: frontmatterOf(path) ?? {}, basename: file.basename };
    },
    runQuery: (block) =>
      runner.run(block.query, { currentAsset: vaultPathToIRI(vaultRelative) }, { refuseUnsetTokens: true }),
    queryBody: (queryUid) => bodyResolver.resolveSparql(queryUid),
  });
}

/**
 * req fec5d5b6 — the fields of a command's input form, read from the input schema of the
 * command's OWN grounding as the resolver projects it (the schema the plugin's input form
 * opens). ⛔ The steps of a composite grounding are deliberately NOT walked: `needsInput`
 * (req 5a88440e item 7) is defined on this same schema, so `needsInput` is "the list is
 * non-empty" by construction; a schema declared only on a step is still checked by
 * `apply`'s pre-flight (req 656bd2d9), which refuses a call that misses a required key.
 */
export function cardInputFields(grounding: GroundingDefinition | undefined): CardInputField[] {
  const schema: unknown = grounding?.inputSchema;
  if (!Array.isArray(schema)) return [];
  const fields: CardInputField[] = [];
  for (const raw of schema) {
    if (typeof raw !== "object" || raw === null) continue;
    const f = raw as Record<string, unknown>;
    if (typeof f.name !== "string") continue;
    fields.push({
      name: f.name,
      type: typeof f.type === "string" ? f.type : null,
      label: typeof f.label === "string" ? f.label : f.name,
      required: f.required === true,
      defaultValue: typeof f.defaultValue === "string" ? f.defaultValue : null,
      targetClassUid: typeof f.targetClassUid === "string" ? f.targetClassUid : null,
    });
  }
  return fields;
}

/** The text-output note of a button that needs input: its field names, `*` = required. */
function inputNote(b: CardButton): string | null {
  return b.needsInput ? `needs input: ${b.inputFields.map((f) => `${f.name}${f.required ? "*" : ""}`).join(", ")}` : null;
}

function printHuman(card: AssetCard): void {
  console.log(`${card.asset.displayName}  (${card.asset.path})`);
  if (card.asset.uid) console.log(`uid: ${card.asset.uid}`);
  if (card.asset.classes.length > 0) console.log(`classes: ${card.asset.classes.join(", ")}`);
  console.log("\nProperties:");
  for (const p of card.properties) {
    const values = p.values.map((v) => v.text).join(", ");
    console.log(`  ${p.label}${p.service ? " (service)" : ""}: ${values}`);
  }
  console.log(`\nBody (${card.body.length} characters${card.body.truncated ? ", truncated" : ""}):`);
  if (card.body.text.length > 0) console.log(card.body.text);
  console.log("\nButtons:");
  if (card.buttons.groups.length === 0) console.log("  (none)");
  for (const g of card.buttons.groups) {
    console.log(`  ${g.title}:`);
    for (const b of g.buttons) {
      const flags = [
        b.cliName ? `(${b.cliName})` : null,
        b.destructive ? "destructive" : null,
        inputNote(b),
      ].filter((x): x is string => x !== null);
      console.log(`    ✓ ${b.label}${flags.length ? `  ${flags.join(" ")}` : ""}`);
    }
  }
  if (card.buttons.hidden.length > 0) {
    console.log(`\nHidden by precondition (${card.buttons.hidden.length}):`);
    for (const b of card.buttons.hidden) {
      const note = inputNote(b);
      console.log(`  ✗ ${b.label}${b.cliName ? `  (${b.cliName})` : ""}${note !== null ? `  ${note}` : ""}`);
    }
  }
  const rel = card.relations;
  console.log(`\nRelations${rel.layoutUid ? ` (layout ${rel.layoutUid})` : ""}:`);
  if (rel.blocks.length === 0 && rel.groups.length === 0) console.log("  (none)");
  const rowLine = (r: { name: string; closed: boolean }): string => `    ${r.closed ? "✓" : "·"} ${r.name}`;
  for (const b of rel.blocks) {
    console.log(`  ${b.title} (${b.total}${b.problem ? `, ${b.problem}` : ""}):`);
    for (const r of b.rows) console.log(rowLine(r));
  }
  for (const g of rel.groups) {
    console.log(`  ${g.property ?? "(body links)"}:`);
    for (const r of g.rows) console.log(rowLine(r));
  }
  for (const q of card.queries ?? []) {
    console.log(`\nQuery ${q.uid} (${q.problem ?? q.rows.length}):`);
    for (const row of q.rows) console.log(`  ${q.columns.map((c) => row[c]?.text ?? "—").join(" | ")}`);
  }
}

export interface CardCommandOptions {
  vault: string;
  json?: boolean;
  useCache?: boolean;
  showHidden?: boolean;
  bodyChars?: string;
  query: string[];
}

/** `exocortex card <target> [--vault <v>] [--json] [--use-cache] [--show-hidden] [--body-chars <n>] [--query <uid>]…`. */
export function cardCommand(): Command {
  return new Command("card")
    .description(
      "Print an asset's card as one document — properties with display labels and a " +
        "service flag, the start of the body, command buttons grouped by category " +
        "(req 5a88440e) and the asset's relations by its Layout (req 66b5d674). One graph load per call.",
    )
    .argument(
      "<target>",
      "Vault-relative path to the asset (a .md file, not a link to a file), or its exo__Asset_uid",
    )
    .option("--vault <path>", "Path to Obsidian vault", process.cwd())
    .option("--json", "Emit the card as one JSON document instead of text")
    .option(
      "--use-cache",
      "Use the persistent triple cache (faster vault loading); notes are not changed, the cache file may be rebuilt",
    )
    .option(
      "--show-hidden",
      "Also list commands that bind but are hidden by their precondition",
    )
    .option(
      "--body-chars <n>",
      `Length of the body start in Unicode code points (default ${DEFAULT_BODY_CHARS})`,
    )
    .option(
      "--query <uid>",
      "Run a query__NamedQuery asset (SELECT) with $currentAsset = the target and add its rows as `queries`. Repeatable.",
      (value: string, previous: string[]) => previous.concat([value]),
      [] as string[],
    )
    .action(async (targetArg: string, options: CardCommandOptions) => {
      ErrorHandler.setFormat((options.json ? "json" : "text") as OutputFormat);
      try {
        const bodyChars = parseBodyChars(options.bodyChars);
        const card = await buildCard(options.vault, targetArg, {
          bodyChars,
          showHidden: options.showHidden ?? false,
          useCache: options.useCache ?? false,
          queries: options.query,
          log: (line) => process.stderr.write(`${line}\n`),
        });
        if (options.json) {
          console.log(JSON.stringify(card, null, 2));
        } else {
          printHuman(card);
        }
      } catch (error) {
        ErrorHandler.handle(error as Error);
        process.exit(ExitCodes.OPERATION_FAILED);
      }
    });
}
