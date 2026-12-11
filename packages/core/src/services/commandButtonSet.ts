import type { ITripleStore } from "../interfaces/ITripleStore";
import type { ILogger } from "../interfaces/ILogger";
import type { IFile, IVaultFileReader, IVaultFrontmatterManager } from "../interfaces/IVaultAdapter";
import { NullLogger } from "../infrastructure/NullLogger";
import { vaultPathToIRI } from "../infrastructure/vault/iri";
import { IRI } from "../domain/models/rdf/IRI";
import { Namespace } from "../domain/models/rdf/Namespace";
import { CommandResolver, type ResolvedCommand } from "./CommandResolver";
import {
  PreconditionEvaluator,
  type EvalContext,
  type HostFunction,
} from "./PreconditionEvaluator";
import { registerDefaultHostFunctions } from "./preconditionHostFunctions";
import { liveClock, type IClock } from "./IClock";

/**
 * An asset's command-button set — req e11cfb66-dfdb-44d5-b3c9-0ee042d58652
 * (RFC 40ada8af, slice 1, AC1). Moved here from the CLI's `resolve-buttons`
 * (Issue #3833, req 960a7ba7) so every surface computes it the same way.
 *
 * **Layer A** — binding-match via the class hierarchy
 * (`CommandResolver.resolveForAssetMulti`, nearest-wins, ordered by the
 * resolver's `(priority, depth, order)`; this ordering IS the button order)
 * **∩ Layer B** — the command's precondition (`PreconditionEvaluator.evaluate`
 * per command, in parallel). A bound command whose precondition is false — or
 * whose evaluation threw (fail-closed) — is HIDDEN, with `reason:
 * "precondition-false"`. Never-bound commands are not enumerated.
 *
 * It mirrors the plugin caller `DynamicCommandButtonGroupBuilder.resolveViaFullPath`
 * BEFORE its RFC-024 class-panel filter: for an asset without an `exo__Layout`
 * panel the visible set equals the rendered set.
 *
 * Neither Obsidian nor CLI code is imported: the vault (the target note and its
 * frontmatter) and the precondition host functions that need a vault
 * (`isInWrongFolder`, `hasObsoleteProperties`, …) come in through ports. The
 * built-in host functions (`registerDefaultHostFunctions`) are registered
 * first, then the port's, in its iteration order.
 */

/** One command in the resolved button set. */
export interface CommandButton {
  /** Command asset UID. */
  readonly id: string;
  /** Human-readable button label (`exo__Asset_label`). */
  readonly label: string;
  /** `exocmd__Command_cliName` slug — `null` for inline-only commands. */
  readonly cliName: string | null;
  /** `exocmd__Command_category` as authored — `null` when uncategorised. */
  readonly category: string | null;
  /** Only on `hidden` entries: why the command did not render. */
  readonly reason?: "precondition-false";
}

/** Result of {@link resolveCommandButtonSet}. Deterministic ordering. */
export interface CommandButtonSet {
  /** Vault-relative path of the target asset. */
  readonly target: string;
  /** Declared `exo__Instance_class` leaves fed to the binding resolver. */
  readonly classes: string[];
  /** Direct `exo__Asset_prototype` ref, or `null`. */
  readonly prototype: string | null;
  /** Bound commands whose precondition holds — the button set, in render order. */
  readonly visible: CommandButton[];
  /** Bound commands whose precondition is false or threw, in resolver order. */
  readonly hidden: CommandButton[];
}

/** The vault port: what the computation reads from the vault. */
export type CommandButtonVaultPort = Pick<IVaultFileReader, "getAbstractFileByPath"> &
  Pick<IVaultFrontmatterManager, "getFrontmatter">;

export interface ResolveCommandButtonSetInput {
  /** The vault graph (already loaded by the caller). */
  readonly tripleStore: ITripleStore;
  /** Reads the target note and its frontmatter. */
  readonly vault: CommandButtonVaultPort;
  /** Vault-relative path of the target note (canonicalised by the caller). */
  readonly targetPath: string;
  /**
   * Host functions a vault-declared `exocmd__Precondition_hostFunction` may
   * name, registered after the built-in ones (a same-named entry replaces a
   * built-in one). An unregistered name evaluates to true (fail-open) — so a
   * caller that omits one shows the commands it gates.
   */
  readonly hostFunctions?: Readonly<Record<string, HostFunction>>;
  /** Clock for `$now`-style precondition tokens. Default: the live clock. */
  readonly clock?: IClock;
  /** Receives the resolver's diagnostics (never stdout in the CLI). */
  readonly logger?: ILogger;
}

const UUID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.md$/i;

/**
 * Clean a frontmatter class / prototype ref the same way the plugin's
 * `DynamicCommandButtonGroupBuilder.extractAssetClasses` does: strip
 * quote/bracket noise and keep only the wikilink TARGET (everything before the
 * first `|` display alias). Returns `null` for non-string / empty values.
 */
export function cleanRef(value: unknown): string | null {
  // A frontmatter ref may be written as a scalar (`exo__Asset_prototype:
  // "[[uid]]"`) OR as a single-item YAML list (`exo__Asset_prototype:\n  -
  // "[[uid]]"`). Both forms are produced in practice — `exocortex-cli create`
  // writes the scalar, hand-authored / list-migrated assets carry the list —
  // so unwrap the first item before normalising. Without this the list form
  // yields `null` and every prototype-scoped CommandBinding silently fails to
  // match (@req:5ad0d6b4-2c9a-4375-bb5b-04e754861bec `I_direct` scenario).
  const scalar = Array.isArray(value) ? value[0] : value;
  if (typeof scalar !== "string") return null;
  let cleaned = scalar.replace(/["'[\]]/g, "").trim();
  const pipe = cleaned.indexOf("|");
  if (pipe !== -1) cleaned = cleaned.slice(0, pipe).trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Extract the raw `exo__Instance_class` leaves from frontmatter (UUID-canon
 * refs in production). These UID leaves drive `resolveForAssetMulti`'s
 * `exo__Class_superClass` ancestor walk (`getClassAncestors(<uid>)` resolves the
 * class file by UID → walks superClass).
 */
export function extractClasses(
  frontmatter: Record<string, unknown> | null,
): string[] {
  if (!frontmatter) return [];
  const raw = frontmatter["exo__Instance_class"];
  const out: string[] = [];
  const collect = (v: unknown): void => {
    const c = cleanRef(v);
    if (c && !out.includes(c)) out.push(c);
  };
  if (typeof raw === "string") collect(raw);
  else if (Array.isArray(raw)) for (const item of raw) collect(item);
  return out;
}

/**
 * Convert a class term IRI to its symbolic class name (`<prefix>__<Local>`);
 * `null` for non-term IRIs (e.g. `obsidian://vault/...md` file IRIs).
 *
 * Through `Namespace.fromTermIRI` — the inverse derived from the SAME
 * `KNOWN_NAMESPACES` array the converter emits with — and not a local regex:
 * a `/ontology/<p>#` regex cannot read a registered W3C vocabulary
 * (`http://www.w3.org/2004/02/skos/core#Concept`), so an instance of the
 * `skos__Concept` stub lost that class name here and a binding authored
 * against it would never match (req e750782f-907b-4573-99ce-f9a5e3150418).
 */
function ontologyIriToSymbolic(value: string): string | null {
  const term = Namespace.fromTermIRI(value);
  return term ? `${term.namespace.prefix}__${term.localName}` : null;
}

/**
 * Derive the SYMBOLIC class names of the target's `exo__Instance_class` from the
 * store. `NoteToRDFConverter` resolves a UID-canon `[[<class-uid>]]` ref to the
 * class's symbolic IRI (`ems#Task`) at the `exo__Instance_class` predicate, so
 * the store already holds the symbolic form the CommandBindings are authored
 * against. This is the store-side equivalent of the plugin's metadata-cache
 * UID→symbolic expansion (`extractAssetClasses` #3141) — necessary because the
 * converter substitutes class-shaped `exo__Asset_label` literals to IRIs too,
 * which broke the resolver's triple-store `resolveLabelByUID` (fixed #4007) and
 * `findUidByLabel` (fixed #4354) when this was written. The plugin sidesteps
 * the label lookup via metadataCache; this reads the already-resolved
 * symbolic instance_class IRIs, which needs no label lookup at all.
 */
export async function deriveStoreSymbolicClasses(
  tripleStore: ITripleStore,
  subjectIRI: string,
): Promise<string[]> {
  const triples = await tripleStore.match(
    new IRI(subjectIRI),
    Namespace.EXO.term("Instance_class"),
    undefined,
  );
  const out: string[] = [];
  for (const t of triples) {
    const v =
      typeof (t.object as { value?: unknown }).value === "string"
        ? (t.object as { value: string }).value
        : String(t.object);
    const sym = ontologyIriToSymbolic(v);
    if (sym && !out.includes(sym)) out.push(sym);
  }
  return out;
}

/**
 * Build a `commandUid → cliName` map from `exocmd__Command_cliName` triples so
 * the button set can carry the CLI slug alongside the human label.
 */
async function buildCliNameMap(
  tripleStore: ITripleStore,
): Promise<Map<string, string>> {
  const cliNameURI = new IRI(
    "https://exocortex.my/ontology/exocmd#Command_cliName",
  );
  const triples = await tripleStore.match(undefined, cliNameURI, undefined);
  const map = new Map<string, string>();
  for (const t of triples) {
    const subj =
      typeof (t.subject as { value?: unknown }).value === "string"
        ? (t.subject as { value: string }).value
        : String(t.subject);
    const obj =
      typeof (t.object as { value?: unknown }).value === "string"
        ? (t.object as { value: string }).value
        : String(t.object);
    const m = subj.match(UUID_RE);
    if (m && obj.length > 0) map.set(m[1], obj);
  }
  return map;
}

/** Parent folder of a vault-relative path (`""` for the vault root). */
function parentFolder(vaultRelative: string): string {
  const slash = vaultRelative.lastIndexOf("/");
  return slash === -1 ? "" : vaultRelative.slice(0, slash);
}

/**
 * Compute the command-button set of one asset (see the module doc).
 * The caller canonicalises `targetPath` to a vault-relative path: the store is
 * keyed by each note's `vaultPathToIRI(path)`, and an absolute or escaping path
 * yields an IRI no subject matches (every precondition ASK then reads false).
 */
export async function resolveCommandButtonSet(
  input: ResolveCommandButtonSetInput,
): Promise<CommandButtonSet> {
  const { tripleStore, vault, targetPath } = input;
  const subjectIRI = vaultPathToIRI(targetPath);

  // Read the target's frontmatter → declared classes + prototype (mirrors the
  // plugin's extractAssetClasses / extractPrototypeIRI inputs).
  const targetNode = vault.getAbstractFileByPath(targetPath);
  const targetFile =
    targetNode !== null && "basename" in targetNode
      ? (targetNode as IFile)
      : null;
  const targetFrontmatter = targetFile
    ? (vault.getFrontmatter(targetFile) as Record<string, unknown> | null)
    : null;
  const frontmatterClasses = extractClasses(targetFrontmatter);
  // Union the raw UID leaves (drive the superClass ancestor walk) with the
  // store's resolved SYMBOLIC instance_class (match class-targeted bindings
  // directly) — see deriveStoreSymbolicClasses. `resolveForAssetMulti` dedups
  // and is idempotent under this pre-expansion.
  const storeSymbolicClasses = await deriveStoreSymbolicClasses(
    tripleStore,
    subjectIRI,
  );
  const assetClasses = [
    ...new Set([...frontmatterClasses, ...storeSymbolicClasses]),
  ];
  const prototypeIRI = cleanRef(targetFrontmatter?.["exo__Asset_prototype"]);
  const assetUidRaw = targetFrontmatter?.["exo__Asset_uid"];
  const assetUid = typeof assetUidRaw === "string" ? assetUidRaw : undefined;

  // Layer A — binding-match via class hierarchy.
  const resolver = new CommandResolver(tripleStore, input.logger ?? NullLogger);
  const resolved: ResolvedCommand[] = await resolver.resolveForAssetMulti(
    subjectIRI,
    assetClasses,
    prototypeIRI ?? undefined,
  );

  // Precondition evaluator: the built-in host functions, then the port's.
  const evaluator = new PreconditionEvaluator(tripleStore, undefined, {
    clock: input.clock ?? liveClock(),
  });
  registerDefaultHostFunctions(evaluator);
  for (const [name, fn] of Object.entries(input.hostFunctions ?? {})) {
    evaluator.registerHostFunction(name, fn);
  }

  const evalContext: EvalContext = {
    targetIRI: subjectIRI,
    filePath: targetPath,
    fileBasename: targetFile?.basename,
    currentFolder: parentFolder(targetPath),
    assetUid,
  };

  const cliNames = await buildCliNameMap(tripleStore);

  // Layer B — per-command precondition filter (parallel, matching the plugin).
  const evaluated = await Promise.all(
    resolved.map(async (rc) => {
      let available: boolean;
      try {
        available = await evaluator.evaluate(
          rc.command.precondition,
          subjectIRI,
          evalContext,
        );
      } catch {
        available = false; // fail-closed on evaluator error (plugin parity)
      }
      return { rc, available };
    }),
  );

  const toButton = (rc: ResolvedCommand): CommandButton => ({
    id: rc.command.id,
    label: rc.command.name,
    cliName: cliNames.get(rc.command.id) ?? null,
    category: rc.command.category ?? null,
  });

  const visible = evaluated.filter((e) => e.available).map((e) => toButton(e.rc));
  const hidden = evaluated
    .filter((e) => !e.available)
    .map((e) => ({ ...toButton(e.rc), reason: "precondition-false" as const }));

  return {
    target: targetPath,
    classes: assetClasses,
    prototype: prototypeIRI,
    visible,
    hidden,
  };
}
