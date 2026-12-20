import { injectable } from "tsyringe";
import type { IFileSystemReader } from "../interfaces/IFileSystemAdapter";
import type { IFileSystemWriter } from "../interfaces/IFileSystemAdapter";
import type { IClock } from "./IClock";
import { liveClock } from "./IClock";
import type { IUidGenerator } from "./IUidGenerator";
import { liveUidGenerator } from "./IUidGenerator";
import type {
  GroundingDefinition,
  InheritanceRuleResolved,
  InputSchemaField,
  PropertyDefaultResolved,
} from "../domain/models/CommandDefinition";
import { GroundingType } from "../domain/constants/GroundingType";
import { resolveTemplateBody } from "./TemplateBodyResolver";
import { base64ToUtf8 } from "../utilities/base64";
import { EffortStatus } from "../domain/constants/EffortStatus";
import {
  EFFORT_STATUS_UID,
  normalizeEffortStatus,
} from "../domain/constants/EffortStatusCanon";
import { IRI } from "../domain/models/rdf/IRI";
import type { WorkflowDefinition } from "../domain/models/WorkflowDefinition";
import { FrontmatterService } from "../utilities/FrontmatterService";
import {
  blockScalarAsSequenceItem,
  decodeYamlBlockScalar,
  decodeYamlQuotedScalar,
  decodeYamlSequenceItem,
  isCompleteDoubleQuotedScalar,
  isUnquotedWikilink,
  listItemIdentity,
  quoteYamlString,
  scalarTypingForRange,
  serializeYamlScalar,
  STRING_SCALAR_PROPERTIES,
} from "../utilities/yamlScalar";
import { canonicalYamlKey } from "./NoteToRDFConverter";
import { extractAssetReference } from "../utilities/extractAssetReference";
import { iriToObsidianName } from "../utilities/iriToObsidianName";
import { xsdDatatypeLocalName } from "../utilities/xsdDatatype";
import type { DeclaredRangesResolver } from "./DeclaredRangesResolver";
import type { NamedQueryRunnerPort } from "./NamedQueryRunner";
import { iriToVaultPath, vaultPathToIRI } from "../infrastructure/vault/iri";
import { DateFormatter } from "../utilities/DateFormatter";
import { DateTimeParsing } from "../infrastructure/sparql/filters/functions/DateTimeParsing";
import { LoggingService } from "./LoggingService";

/**
 * RFC 36347daf Phase 2 — EffortStatus enum ↔ TBox UUID bijection. Used by
 * workflow_transition dispatcher to translate WorkflowTransition.to (an
 * EffortStatus symbolic name) into a UID-canon wikilink target. UIDs match
 * vault `assetspaces/ems/<uid>.md` files in `kitelev/exoas-ems` (mounted
 * only in vault-2025 / vault-exodev — NOT a submodule of `exocortex` repo,
 * so a static vault-fixture-parity test along the lines of
 * `grounding-type-vault-fixture-parity.test.ts` is not feasible here).
 *
 * Drift guards (defense in depth):
 *   1. `Record<EffortStatus, string>` — compile-time coverage of all 7 enum values.
 *   2. `GroundingExecutor.status_uid_integrity.test.ts` — runtime UUID-shape
 *      + uniqueness + pinned-UID assertions; catches accidental TS-side
 *      renames before they reach a release.
 *   3. Surface signal at runtime: if a status TBox file is renamed in the vault
 *      without a TS update, the wikilink `[[<old-uid>]]` written by
 *      `executeWorkflowTransition` becomes a broken wikilink — Obsidian renders
 *      it in red and SPARQL queries for the status fail to resolve. NOT caught
 *      by `~/.claude/hooks/validate-wikilinks.sh` (that hook fires only on
 *      Claude Code Write/Edit tool calls, not on plugin runtime writes via
 *      the Obsidian Vault API).
 *
 * Adding a new EffortStatus value forces this map to be updated (TS compile
 * error). Renaming a vault TBox status file requires manually editing this
 * map to the new UID + bumping the submodule pointer.
 */
/**
 * ⛤ DERIVED from the canon in `domain/constants/EffortStatusCanon`, not authored
 * here (issue #4056). This table and the plugin's `FALLBACK_EFFORT_STATUS_VALUES`
 * held the same six UIDs in two shapes, and BOTH had to be hand-edited when
 * `ToDo`/`Analysis` were deleted on 2026-08-13 — the drift point had already
 * fired once. The re-export keeps every existing importer unchanged.
 */
export const STATUS_UID_BY_ENUM = EFFORT_STATUS_UID;


// RFC 36347daf Phase 2 — UID → AssetClass label map for the built-in status
// workflows (Task/Project/Meeting). Extracted to a shared constant so the
// data-driven WorkflowResolver can reuse it without importing GroundingExecutor
// (avoids an import cycle). Re-exported here for backward compatibility with
// `GroundingExecutor.status_uid_integrity.test.ts`.
export { CLASS_UID_TO_LABEL } from "../domain/constants/WorkflowClassUids";
import {
  installDefaultResolvers,
  getResolver,
  type ResolverContext,
} from "./SubstitutionResolverRegistry";

// Install built-in resolvers on module import so executor doesn't need an
// explicit bootstrap call from each consumer. Idempotent (Map overwrites).
installDefaultResolvers();

/**
 * Result of executing a grounding action.
 *
 * `openPath` is set by `create_instance` to the vault-relative path of the
 * newly written asset; presentation layers use it to open the file in a new
 * tab after a successful run (Issue #3184 B5). Surface-agnostic — the core
 * executor only reports the path; opening is wired by the platform adapter
 * (Obsidian plugin / CLI / test harness).
 */
export interface ExecutionResult {
  readonly success: boolean;
  readonly error?: string;
  readonly openPath?: string;
  /**
   * Issue #3918 — vault-relative paths of assets created as a SIDE EFFECT by a
   * `composite` grounding (a composite whose steps include one or more
   * `create_instance` steps, plus any created by nested composite steps). Set
   * by `executeComposite`; consumed by `apply --json` to surface a `created`
   * entry (uuid/path/label) per composite-created file.
   *
   * Deliberately DISTINCT from `openPath`: `openPath` is the single path the
   * presentation layer (`CommandExecutionFlow`) opens in a new tab, so a
   * composite leaves `openPath` UNSET and reports its creations via
   * `createdPaths` instead — surfacing-only, no automatic tab-open. Omitted
   * (undefined) when the composite created nothing → today's `{ success: true }`
   * output is byte-identical.
   */
  readonly createdPaths?: readonly string[];
  /**
   * Marks an unsuccessful result as a benign "not applicable" outcome rather
   * than a hard failure. Set by `workflow_transition` when the target asset's
   * class has no applicable status workflow (e.g. `ems__Action`, which has its
   * own one-shot lifecycle, or a class for which no `ems__Workflow` ABox /
   * `ems__Effort_workflow` override exists). The presentation layer surfaces
   * this as an informational notice — NOT a "Command failed" error — so a
   * generic status-transition button rendered on such a class degrades
   * gracefully instead of crashing. See `CommandExecutionFlow`.
   */
  readonly notApplicable?: boolean;
}

/**
 * RFC 918a2b65 Phase 2 — translate a `Grounding_targetValueRef` value into a
 * class label for the `service_call/updateProperty` class-flip dispatch
 * (Convert to Task / Convert to Project). The ref arrives as one of:
 *   - bare label `"ems__Task"` (older vault clones, test fixtures, CLI usage
 *     without TBox warm-up);
 *   - bare UUID `"1b20a8f0-..."` (post-#3165 migration, UUID-canon TBox).
 *
 * Returns the class label (`"ems__Task"` or `"ems__Project"`) if recognised;
 * undefined otherwise. Extending the set of recognised classes requires a
 * separate RFC for class-flip generalisation (`class_convert` grounding type).
 */
function resolveClassFlipTarget(
  ref: string | undefined,
): string | undefined {
  if (!ref) return undefined;
  // UUID-canon match — the only two class-flip targets in scope today.
  if (ref === "1b20a8f0-d745-4e93-91db-4531b3df120e") return "ems__Task";
  if (ref === "7db5eeff-718a-49b0-8d2b-39b084a356e3") return "ems__Project";
  // Bare label match (CommandResolver may have downgraded to label-form when
  // the class TBox file was absent from the resolution store, see #3220).
  if (ref === "ems__Task" || ref === "ems__Project") return ref;
  return undefined;
}

/**
 * Input parameters collected from the user (for service_call groundings).
 * UI layer collects these via modals; CLI via interactive prompts or --arg flags.
 */
export type UserInput = Record<string, unknown>;

/**
 * RFC-028 Findings 3+4 (extended for named `$input.<key>` keys, Issue #3779):
 * decide whether a value TEMPLATE references an input the caller did not
 * provide, and name the key they owe us.
 *
 * Checked against the TEMPLATE — never the substituted output — so a value that
 * legitimately RESOLVES to free text containing a `$input` / `$value` substring
 * (relabel to "Fix $input handling") is not mis-flagged (#3779 review MEDIUM).
 *
 * Issue #4298 — exported so a PRE-FLIGHT check (`apply --dry-run`) reaches the
 * verdict through THIS code rather than a copy of it. A copy would be a second
 * source of truth for "which key is missing", free to drift from the executing
 * one; then a dry-run could bless a call the real run refuses, which is exactly
 * the defect being fixed.
 *
 * @returns the `--input '{"<key>":...}'` hint, or `null` when nothing is missing.
 */
export function missingInputHint(
  template: string,
  userInput?: UserInput,
): string | null {
  const inputRecord = (userInput ?? {}) as Record<string, unknown>;
  const isProvided = (v: unknown): boolean => v !== undefined && v !== null;
  const referencedKeys = [...template.matchAll(/\$input\.([A-Za-z_]\w*)/g)].map(
    (m) => m[1],
  );
  const usesAnonInput =
    /\$input\b(?!\.)/.test(template) || /\$value\b/.test(template);
  const missingKey = referencedKeys.find((k) => !isProvided(inputRecord[k]));
  if (missingKey !== undefined) return `--input '{"${missingKey}":...}'`;
  if (usesAnonInput && !isProvided(inputRecord.value))
    return `--input '{"value":...}'`;
  return null;
}

/** The ONE wording for a missing-input refusal (Issue #4298 — shared verbatim
 * between the executing path and the `--dry-run` pre-flight). */
export function missingInputError(
  hint: string,
  groundingType: string = GroundingType.PROPERTY_SET,
): string {
  return `${groundingType}: value template references an input that was not provided (${hint} required)`;
}

/**
 * The text the missing-input check reads for a `property_replace`: both of its
 * expressions, `from` first. ONE function for the executing step and for the
 * pre-flight, so the two cannot name different missing keys for one call
 * (review of PR #4653: checked separately, `from: $value` + `to: $input.to`
 * made the step report `value` and the pre-flight `to`).
 */
function replaceInputTemplate(
  g: Pick<GroundingDefinition, "replaceFromExpression" | "replaceToExpression">,
): string | undefined {
  const expressions = [g.replaceFromExpression, g.replaceToExpression].filter(
    (e): e is string => e !== undefined,
  );
  return expressions.length > 0 ? expressions.join("\n") : undefined;
}

/**
 * Issue #4298 — pre-flight a grounding WITHOUT executing it: walk its value
 * templates (and, for a composite, those of every step) and return the first
 * missing-input hint. The templates are those the executing path itself
 * checks: the `targetValue*` of a `property_set`, the `appendExpression` of a
 * `property_append` and the two `replace*Expression`s of a `property_replace`
 * (the last two since ems__Bug 3abb3977).
 *
 * ⛔ Only STATICALLY KNOWN value sources are inspected. `targetValueQuery`
 * computes its template by RUNNING a query, so the template does not exist
 * before execution and this function deliberately says nothing about it — a
 * pre-flight that guessed there could refuse a call that would have succeeded,
 * which is worse than the false-green it replaces.
 *
 * @returns the hint for the first step that is missing an input, else `null`.
 */
export function findMissingInput(
  grounding: GroundingDefinition,
  userInput?: UserInput,
): string | null {
  return locateMissingInput(grounding, userInput)?.hint ?? null;
}

/**
 * {@link findMissingInput} with the refusal already worded — the SAME text the
 * executing path returns for that grounding type, so a `--dry-run` and the real
 * run cannot drift (Issue #4298; extended to `property_append` /
 * `property_replace` by ems__Bug 3abb3977).
 */
export function findMissingInputError(
  grounding: GroundingDefinition,
  userInput?: UserInput,
): string | null {
  const missing = locateMissingInput(grounding, userInput);
  return missing === null
    ? null
    : missingInputError(missing.hint, missing.groundingType);
}

function locateMissingInput(
  grounding: GroundingDefinition,
  userInput?: UserInput,
): { hint: string; groundingType: string } | null {
  const staticTemplate = (g: GroundingDefinition): string | undefined => {
    // ⛔ Type-gated on purpose: each type is asked ONLY about the expressions
    // its own executing branch substitutes — `executePropertySet` its
    // `targetValue*`, `executePropertyAppend` its `appendExpression`,
    // `executePropertyReplace` its two `replace*Expression`s (the last two
    // since ems__Bug 3abb3977). A `body_template` / `service_call` grounding
    // is never refused for a missing input, and neither is a field that is
    // merely CARRIED by a type that ignores it: the parser keeps
    // unknown-for-the-type fields, so an append grounding with a stray
    // `targetValue*` must not be refused for it — a pre-flight refusing a call
    // the executor would have run happily is worse than the false-green this
    // whole change removes.
    if (g.type === GroundingType.PROPERTY_APPEND) return g.appendExpression;
    if (g.type === GroundingType.PROPERTY_REPLACE)
      return replaceInputTemplate(g);
    if (g.type !== GroundingType.PROPERTY_SET) return undefined;
    if (g.targetValueRef !== undefined) return `"[[${g.targetValueRef}]]"`;
    if (g.targetValueLiteral !== undefined) return g.targetValueLiteral;
    if (g.targetValueSubstitution !== undefined)
      return g.targetValueSubstitution;
    return undefined; // targetValueQuery — template only exists after the query runs
  };

  const visit = (
    g: GroundingDefinition,
  ): { hint: string; groundingType: string } | null => {
    const template = staticTemplate(g);
    if (template !== undefined) {
      const hint = missingInputHint(template, userInput);
      if (hint !== null) return { hint, groundingType: g.type };
    }
    for (const step of g.steps ?? []) {
      const found = visit(step);
      if (found !== null) return found;
    }
    return null;
  };

  return visit(grounding);
}

/**
 * req 656bd2d9 — the `--input` key whose sources are `labelTemplate` /
 * `omitLabel` rather than a property writer.
 *
 * Read off the mechanism: {@link GroundingExecutor.executeCreateInstance}
 * `continue`s on `label` (and on `body` / `plannedDate`) before its
 * `properties[key] = value` write, so it is an engine input rather than a
 * property key. Only `label` needs a name here — the pre-flight does not judge
 * whether a key is "known", because passing an arbitrary PROPERTY key through
 * `--input` is a supported way to populate the created asset (see
 * {@link findInputSchemaViolation}).
 */
const ENGINE_RESERVED_LABEL_KEY = "label";

/** The ONE wording for a schema-required missing-key refusal (req 656bd2d9). */
export function missingRequiredInputError(key: string): string {
  return `input_schema: required input "${key}" was not provided and no declared source supplies it (--input '{"${key}":...}' required)`;
}

/**
 * ems__Bug d849f92c — input keys a registered service reads as the same slot
 * as another key (`createAsset`: `prototypeUID ?? prototype`). A payload that
 * fixes one of them is overridden by an input carrying the other, so the
 * override guard treats them as one key. Keep in sync with the services'
 * `userInput.a ?? userInput.b` reads (`packages/services`). Priority chains
 * that fall back across DIFFERENT meanings (createAsset: input `isDefinedBy`
 * → parent's isDefinedBy → `ownerIdentity`) are not synonyms and are not
 * covered — no live payload fixes those keys.
 */
const PAYLOAD_KEY_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  prototype: ["prototypeUID"],
  prototypeUID: ["prototype"],
};

/**
 * ems__Bug d849f92c — see the call site in `executeServiceCall`: returns the
 * first `userInput` key that would override a key hard-wired by the
 * `serviceCallPayload` (after substitution), unless the grounding's own
 * `inputSchema` declares that key or the input repeats the payload's value.
 * Exported for the unit axes.
 */
export function findPayloadKeyOverride(
  defaults: Record<string, unknown>,
  userInput: UserInput | undefined,
  inputSchema: readonly InputSchemaField[] | undefined,
): string | null {
  if (!userInput) return null;
  const declared = new Set((inputSchema ?? []).map((f) => f.name));
  const provided = userInput as Record<string, unknown>;
  for (const key of Object.keys(provided)) {
    if (declared.has(key)) continue;
    const value = provided[key];
    // Defensive: JSON input never carries `undefined`, a programmatic caller
    // may — an absent value overrides nothing.
    if (value === undefined) continue;
    // The key itself and every synonym a service reads it under (review of
    // #4761: createAsset takes `prototypeUID ?? prototype`, so an input
    // `prototypeUID` overrode a payload `prototype` without colliding by name).
    // Own-property lookup: `constructor` / `__proto__` as an input key must
    // not resolve to Object.prototype members.
    const synonyms = Object.prototype.hasOwnProperty.call(PAYLOAD_KEY_SYNONYMS, key)
      ? PAYLOAD_KEY_SYNONYMS[key]
      : [];
    const names = [key, ...synonyms];
    for (const name of names) {
      if (!Object.prototype.hasOwnProperty.call(defaults, name)) continue;
      if (JSON.stringify(value) === JSON.stringify(defaults[name])) continue;
      return key;
    }
  }
  return null;
}

/**
 * req 656bd2d9 — pre-flight a call against the command's OWN declared input
 * contract (`exocmd__Grounding_inputSchema`), WITHOUT executing it.
 *
 * Refuses exactly one thing: **a required key that no declared source supplies.**
 * Fail-open by construction — the refusal fires only when the key is absent or
 * blank AND the schema field declares no `defaultValue` AND no node of the
 * grounding TREE declares something that supplies it. Measured 2026-09-24 over
 * the 35 schema-carrying groundings of the three canonical vaults, five live
 * commands would be falsely refused without that last clause.
 *
 * ⛔ It deliberately does NOT refuse a key the schema does not declare, and that
 * restraint is load-bearing rather than an omission. Passing an arbitrary
 * PROPERTY key through `--input` is a supported, documented workflow: the
 * `executive-assistant` skill §5.2 states it verbatim ("Доп. property проходят
 * через `--input` напрямую (любой ключ кроме `label` → frontmatter):
 * `ems__Effort_blocker`, `ems__Effort_priority`") and ships a call carrying
 * `ems__Effort_blocker`, while `create-task`'s grounding declares only `label`.
 * An undeclared-key refusal therefore breaks the founder's live task-capture
 * flow — 95 / 17 / 50 assets carry `ems__Effort_blocker` in vault-exodev /
 * vault-my / vault-ecorp (canaries 1749 / 717 / 1061). The ticket's own bad call
 * (`--input '{"value":"…"}'`) is still refused, by the required clause: it
 * supplies no `label`, and `create-task` declares no `defaultValue`,
 * `labelTemplate` or `omitLabel`.
 *
 * ⛔ Independent of {@link findMissingInput} and its deliberate `PROPERTY_SET`
 * type-gate: that one inspects a *value template* (and is gated because a
 * non-`property_set` grounding may carry a stray `targetValue*` the executor
 * ignores), this one inspects the *declared schema*. Keeping them separate is
 * why the axis locking that gate stays green with no edit.
 *
 * Applies to every grounding type, because a declared `inputSchema` is the
 * command author's contract regardless of how the grounding spends the value —
 * `property_set` reads it through a template, `create_instance` writes it as a
 * property, `service_call` hands it to a service. All three are broken by a
 * missing required input, in their own way.
 *
 * Both the declared FIELDS and the sources are collected over the whole tree:
 * a composite may carry the schema on any node, and it runs over the
 * ALREADY-RESOLVED definition, so a step living in a different assetspace than
 * its composite (2 of the 3 steps of the live `bab33aac` do) is reached through
 * the resolver's wikilink resolution, not through file adjacency.
 *
 * @returns the refusal message, or `null` when the call satisfies the contract.
 */
export function findInputSchemaViolation(
  grounding: GroundingDefinition,
  userInput?: UserInput,
): string | null {
  // Collect declared fields over the TREE, symmetrically with the source walk
  // below: taking them from the root only would silently skip the contract of a
  // composite that declares its schema on a step. First declaration of a name
  // wins, matching the resolution order a caller reads top-down.
  const fields: InputSchemaField[] = [];
  const seenField = new Set<string>();
  const collect = (g: GroundingDefinition): void => {
    for (const f of g.inputSchema ?? []) {
      if (seenField.has(f.name)) continue;
      seenField.add(f.name);
      fields.push(f);
    }
    for (const step of g.steps ?? []) collect(step);
  };
  collect(grounding);

  // No declared schema anywhere → no declared contract → nothing to enforce.
  if (fields.length === 0) return null;

  const provided = (userInput ?? {}) as Record<string, unknown>;

  // Blank counts as absent: a `--input '{"label":"  "}'` would otherwise satisfy
  // the contract and still land on the "Untitled" fallback, which is the exact
  // degradation this requirement removes.
  const isSupplied = (v: unknown): boolean =>
    v !== undefined &&
    v !== null &&
    !(typeof v === "string" && v.trim().length === 0);

  /**
   * Does ANY node of the grounding tree declare something that supplies `key`?
   *
   * For the engine-reserved `label` the sources are `labelTemplate` and
   * `omitLabel` — NOT a `propertyDefault` on `exo__Asset_label`: the Universal
   * Default Template's entry for it substitutes `$userInputLabel`, i.e. it
   * forwards the very input we are checking for and supplies nothing of its own.
   *
   * `serviceCallPayload` and a standalone `Grounding_isDefinedBy` are sources
   * too, and for a mechanical reason rather than for completeness' sake:
   * `executeServiceCall` merges the payload's keys into `userInput` as defaults
   * and injects `isDefinedBy` the same way, so a required key they carry IS
   * supplied by the time the service runs. 4 groundings in `exoas-exocmd` carry
   * a payload today, none of them declaring that key as required — i.e. this
   * arm currently fires for nobody, and is here so the enumerated source list
   * matches the executor instead of merely most of it.
   *
   * ⛤ The `key !== "label"` conjunct is DEFENSIVE, and measured as such rather
   * than assumed: `canonicalYamlKey("label")` is `"label"` while
   * `canonicalYamlKey("exo__Asset_label")` is `"exo__Asset_label"` (the
   * unprefixing whitelist covers `aliases`, not `label`), so the two never
   * compare equal and removing the conjunct changes no outcome a resolved
   * grounding can produce — `resolvePropertyDefaults` names a default by its
   * property asset's label, which is the prefixed form. It is kept because that
   * non-equality is a property of a DIFFERENT module, and this file should not
   * silently depend on it; the mutant spec records the empty red set instead of
   * pretending the conjunct is load-bearing.
   *
   * ⛤ That dependency is already watched, so the conjunct is not a permanently
   * sleeping guard: `UNPREFIXED_ASSET_FIELDS` is `{draft, pinned, aliases}` and
   * adding to it reddens existing axes elsewhere
   * (`packages/cli/tests/integration/canonical-key-single-source.integration.test.ts`,
   * and `packages/cli/tests/unit/commands/create.test.ts` says it outright:
   * "add a fifth entry to `UNPREFIXED_ASSET_FIELDS` and the copy diverges").
   * Whoever adds `label` there will be told by those tests; THIS comment tells
   * them what changes here when they do — the conjunct stops being defensive and
   * starts carrying the refusal.
   */
  const hasDeclaredSource = (key: string): boolean => {
    const canonical = canonicalYamlKey(key);
    const isLabel = key === ENGINE_RESERVED_LABEL_KEY;
    const payloadSupplies = (g: GroundingDefinition): boolean => {
      if (g.serviceCallPayload === undefined) return false;
      try {
        const parsed: unknown = JSON.parse(g.serviceCallPayload);
        return (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          Object.prototype.hasOwnProperty.call(parsed, key)
        );
      } catch {
        // A payload that does not parse supplies nothing; the executor logs its
        // own error for it, and guessing here would refuse a call on the
        // strength of a malformed field we do not own.
        return false;
      }
    };
    const visit = (g: GroundingDefinition): boolean => {
      if (isLabel && (g.labelTemplate !== undefined || g.omitLabel)) return true;
      if (
        !isLabel &&
        (g.propertyDefault ?? []).some(
          (pd) => canonicalYamlKey(pd.propertyName) === canonical,
        )
      )
        return true;
      if (
        !isLabel &&
        (g.inheritanceRule ?? []).some(
          (ir) => canonicalYamlKey(ir.targetPropertyName) === canonical,
        )
      )
        return true;
      if (key === "isDefinedBy" && g.isDefinedBy !== undefined) return true;
      if (payloadSupplies(g)) return true;
      return (g.steps ?? []).some(visit);
    };
    return visit(grounding);
  };

  for (const field of fields) {
    if (field.required !== true) continue;
    if (isSupplied(provided[field.name])) continue;
    // Symmetric with `isSupplied`: a blank `defaultValue` prefills nothing, so
    // treating it as a source would excuse a required key that still ends up
    // empty — the asymmetry a reviewer caught on the first round.
    if (isSupplied(field.defaultValue)) continue;
    if (hasDeclaredSource(field.name)) continue;
    return missingRequiredInputError(field.name);
  }

  return null;
}

/**
 * req 8d27f21d — what `executeServiceCall` remembers about its target across
 * `service.execute`: the bytes before the call and, for a target that is not
 * yet UUID-canon-named, the path rename-to-uid would move it to.
 */
interface ServiceCallSnapshot {
  bytes: string;
  canon?: string;
}

/** Well-formed UUID (8-4-4-4-12 hex) — the only uid shape that may become a path. */
const UUID_CANON_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Literal datatypes a range may name outside the `xsd:` namespace, as a CURIE
 * and as an IRI. An IRI of this list has the FORM of a class IRI, so it has to
 * be told apart by name; the CURIE entries serve the label spelling
 * (`rdfs__Literal`), which is checked as its CURIE (`labelAsCurie`).
 */
const NON_XSD_LITERAL_RANGES = new Set<string>([
  "rdfs:Literal",
  "http://www.w3.org/2000/01/rdf-schema#Literal",
  ...["langString", "HTML", "XMLLiteral", "JSON", "PlainLiteral"].flatMap(
    (name) => [
      `rdf:${name}`,
      `http://www.w3.org/1999/02/22-rdf-syntax-ns#${name}`,
    ],
  ),
  ...["real", "rational"].flatMap((name) => [
    `owl:${name}`,
    `http://www.w3.org/2002/07/owl#${name}`,
  ]),
]);

/**
 * The three ways a range NAMES A CLASS: an IRI (what the triple store hands
 * back — symbolic `https://exocortex.my/ontology/exo#Class`, a W3C class such as
 * `skos:Concept`, or a file IRI), a single wikilink, or a `<prefix>__<Name>`
 * label (what a frontmatter scan hands back).
 */
const CLASS_RANGE_FORMS: readonly RegExp[] = [
  /^(?:https?|obsidian):\/\/\S+$/,
  /^\[\[[^[\]]+\]\]$/,
  /^[A-Za-z][\w-]*__\w+$/,
];

/**
 * `<prefix>__<Name>` as `<prefix>:<Name>`; any other spelling as it is. A
 * datatype written as a label (`xsd__string`, `rdfs__Literal`) has the form of
 * a class label, so it is told apart by the name it spells.
 */
function labelAsCurie(range: string): string {
  const label = /^([A-Za-z][\w-]*)__(\w+)$/.exec(range);
  return label === null ? range : `${label[1]}:${label[2]}`;
}

/**
 * Issue #4603 — does a property's declared `exo__Property_range` say that its
 * values are REFERENCES to other assets?
 *
 * True only when a range is declared and EVERY value of it names a class (see
 * `CLASS_RANGE_FORMS`) that is not a literal datatype — an XSD datatype or one
 * of `NON_XSD_LITERAL_RANGES`, as an IRI, a CURIE or a label. `exo__Instance_class`
 * (range `exo__Class`) is the case this exists for. An absent range, an empty
 * one, a mixed one, or a value in no recognised form (one live definition
 * declares the plain word `URL`) yields `false`: the caller then writes the
 * value exactly as it arrived.
 *
 * Measured on vault-exodev, 2026-12-02 (596 range values): 429 name a class,
 * 166 an XSD datatype, 1 is the plain word above.
 */
export function rangeDeclaresReferences(
  declaredRange: readonly string[] | undefined,
): boolean {
  if (declaredRange === undefined || declaredRange.length === 0) return false;
  return declaredRange.every((value) => {
    const range = value.trim();
    const name = labelAsCurie(range);
    return (
      CLASS_RANGE_FORMS.some((form) => form.test(range)) &&
      xsdDatatypeLocalName(name) === null &&
      !NON_XSD_LITERAL_RANGES.has(name)
    );
  });
}

/**
 * Issue #3220 — execution-time class-label → canonical-UID resolver.
 *
 * `create_instance` writes `exo__Instance_class` from `grounding.targetClass`.
 * That value may arrive in label-form (e.g. `"ems__Task"`) instead of the
 * UUID-canon form (`"1b20a8f0-..."`) whenever the command was resolved against
 * a store that does NOT contain the class TBox file — which is exactly what
 * the cold-start resolution paths use:
 *
 *   - `ExocmdFastResolver` (#3171, removed in Phase 3c) built a mini-store from
 *     the open asset plus `assetspaces/exocmd/*.md` only — never `assetspaces/ems`
 *     where the UUID-named class TBox files live.
 *   - the persisted binding cache (#3183) yields `ResolvedCommand`s whose
 *     `grounding.targetClass` was baked at write time and survives an Obsidian
 *     restart on disk.
 *
 * In both cases `CommandResolver.findUidByLabel` (#3212) returns null for lack
 * of the TBox label triple, so the grounding bakes the bare label. Re-resolving
 * here, at execution time, against an always-warm source (the Obsidian metadata
 * cache, injected by the plugin) guarantees UID-form regardless of which path
 * produced the grounding. A `null` return (no resolver wired, test/CLI harness,
 * unknown label) leaves the ref untouched — backward-compatible label-form.
 */
export type ClassLabelToUidResolver = (
  label: string,
) => string | null | Promise<string | null>;

/**
 * T1 "Create Instance" homoiconic button (project bbe40f8c) — resolve a
 * vault asset reference (bare UID or label) to the vault-relative folder of
 * the file it points at. Powers the `$isDefinedByFolder` target-folder token
 * so a `create_instance` grounding can place the new asset co-located with its
 * chosen `exo__Asset_isDefinedBy` ontology (co-location invariant) WITHOUT a
 * second relocation pass.
 *
 * Injected by the host (plugin via metadataCache, CLI via the folder-repair
 * helpers). A `null` return — no resolver wired, ref not found — leaves the
 * executor to fall back to the host folder, so the create never fails on a
 * resolution gap.
 */
export type RefToFolderResolver = (
  ref: string,
) => string | null | Promise<string | null>;

/**
 * req c03f9e3e — per-ontology efforts routing. Resolves a bare asset reference
 * (a UID, after the executor strips quotes / `[[ ]]` / `|alias`) to that asset's
 * parsed frontmatter, so the executor can make a SECOND hop from the click-target
 * (area → the area's `exo__Asset_isDefinedBy` ontology → that ontology's
 * `exo__Ontology_effortsOntology`). Sibling of {@link RefToFolderResolver}: the
 * core executor is storage-agnostic, so the host injects a metadata-cache (plugin)
 * or filesystem (CLI) backed implementation. A `null` return — no resolver wired,
 * ref not found — makes the two-hop resolver yield nothing, so the create is not
 * routed and co-locates with the click-target (opt-in / no failure on a gap).
 */
export type RefToFrontmatterResolver = (
  ref: string,
) =>
  | Record<string, unknown>
  | null
  | Promise<Record<string, unknown> | null>;

/** UUID-v4 sniff used to skip resolution for already-canonical class refs. */
const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * RFC v2 Phase 3a marker emitted by CommandResolver for context-dependent
 * SubstitutionToken resolvers (`target`, `targetFolder`). Context-independent
 * resolvers (`today`, `todayStart`) are resolved at parse time and never reach
 * the executor in marker form. Shape: `__SUBSTITUTE__<resolver-id>__<token-uid>__`.
 *
 * Phase 3b executor recognises this exact shape and substitutes the resolved
 * value at execution time when the click-target IRI / file path is known.
 */
const SUBSTITUTION_MARKER_RE =
  /^__SUBSTITUTE__([a-zA-Z][a-zA-Z0-9_]*)__[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}__$/;

/**
 * RFC 727572d2 — parameterised marker shape emitted for TokenInvocation
 * wrappers. The base64 segment carries the literal `_parameter` (URL-safe
 * encoding so property labels containing `__` round-trip without ambiguity).
 *
 * Shape: `__SUBSTITUTE_P__<resolver-id>__<token-uid>__<base64-param>__`
 */
const PARAMETERISED_MARKER_RE =
  /^__SUBSTITUTE_P__([a-zA-Z][a-zA-Z0-9_]*)__[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}__([A-Za-z0-9_-]*)__$/;

/**
 * A named service that can be invoked by service_call groundings.
 */
export interface IGroundingService {
  execute(targetIRI: string, userInput?: UserInput): Promise<void>;
}

/**
 * Registry for named services callable from vault-defined groundings.
 *
 * Services are registered by ID (e.g., "TaskStatusService") and invoked
 * when a service_call grounding references them.
 */
export class ServiceRegistry {
  private readonly services = new Map<string, IGroundingService>();

  register(serviceId: string, service: IGroundingService): void {
    this.services.set(serviceId, service);
  }

  get(serviceId: string): IGroundingService | undefined {
    return this.services.get(serviceId);
  }

  has(serviceId: string): boolean {
    return this.services.has(serviceId);
  }

  getRegisteredIds(): string[] {
    return Array.from(this.services.keys());
  }
}

/** Maximum depth for composite grounding to prevent infinite recursion */
const MAX_COMPOSITE_DEPTH = 20;

/**
 * Issue #4601 — the waits, in milliseconds, between the re-reads of a file
 * that read back EMPTY (`readPastEmptyGap`).
 *
 * A writer that rewrites a file in place leaves it empty between its
 * `open(O_TRUNC)` and its `write`. Measured 2026-12-02 on macOS with Node
 * writers (`writeFileSync` and `fs.promises.writeFile`, 400 writes of a 2 kB
 * file each): the file stayed empty for 0.02–0.06 ms at the median and for
 * 0.35 ms at most. The first wait is about 30 times that maximum; the later
 * ones are margin for writers that were NOT measured (another runtime, a
 * loaded machine). A file that really is empty costs 200 ms PER READ that
 * goes through the ladder — a composite pays it for its snapshot and again
 * for the step that then refuses.
 */
const EMPTY_TARGET_REREAD_DELAYS_MS: readonly number[] = [10, 40, 150];

/**
 * Executes grounding actions for dynamic commands (RFC-009 §5.4).
 *
 * The "write side" of the Dynamic Command System. Once a precondition passes,
 * GroundingExecutor applies the actual change to the target asset.
 *
 * Supported grounding types:
 * - `property_set` — set a frontmatter property to a value
 * - `property_delete` — remove a frontmatter property
 * - `composite` — execute multiple groundings sequentially with rollback
 * - `service_call` — delegate to a registered TypeScript service
 * - `sparql_update` — stub (NotImplementedError), pending UpdateExecutor support
 *
 * Variable substitution in serviceCallPayload / appendExpression / property_set values:
 * - `$now` → current ISO 8601 timestamp
 * - `$today` → current date (YYYY-MM-DD)
 * - `$target` → IRI of the target asset
 *
 * Substitution applies to `property_set` raw values and to `service_call`
 * JSON `serviceCallPayload` defaults (Issue #2999 / RFC 5a61a359 Phase C.0,
 * service_call the template is parsed first and every string value is
 * substituted (ems__Bug cb0e8c14; keys never), so any string position inside
 * the JSON object can reference a token, e.g.
 * `{"prototype":"$target"}` resolves to `{prototype: <targetIRI>}`.
 *
 * Issue #2430, #2999
 */
/**
 * RFC 36347daf Phase 2 — pluggable workflow resolver. Allows
 * `executeWorkflowTransition` to look up the active Workflow for the target
 * asset's class at execution time. Optional — when absent (tests, CLI
 * without store hydration), the workflow_transition dispatch fails loud
 * with a clear error message.
 *
 * `resolveForAssetOrNull` is data-driven: it accepts the raw class references
 * (each UID-canon `"<uid>"`, alias `"<uid>|label"`, or bare label) from the
 * target's possibly multi-valued `exo__Instance_class` and returns the
 * applicable workflow, or `null` when no class has one (a per-asset
 * `ems__Effort_workflow` override, a per-class `ems__Workflow` ABox, and the
 * built-in Task/Project/Meeting defaults are all consulted). A `null` return is
 * NOT an error — the dispatcher treats it as "no status workflow for this class"
 * and degrades gracefully (no crash on non-Effort / lifecycle-only classes such
 * as `ems__Action`).
 */
export type WorkflowResolverPort = {
  resolveForAssetOrNull(
    subjectIRI: IRI,
    classRefs: readonly string[],
  ): Promise<WorkflowDefinition | null>;
};

/**
 * RFC 36347daf Phase 2 — load a Grounding by UID. Used by
 * `executeWorkflowTransition` to resolve `WorkflowTransition_postActions`
 * references at execution time without coupling GroundingExecutor to
 * CommandResolver directly. Plugin/CLI passes
 * `(uid) => commandResolver.loadGroundingByUid(uid)`.
 */
export type GroundingLoaderPort = (
  uid: string,
) => Promise<GroundingDefinition | null>;

/**
 * Subproject 17f58ebe Веха 3 — load an `exotemplate__Template` asset's markdown
 * BODY by UID, for `body_template` groundings that reference a template via
 * `templateRef`. Returns the body (frontmatter stripped) or `null` when the
 * template UID is unresolvable. When absent (CLI/test without a vault index),
 * `body_template` falls back to the inline `bodyTemplate` literal or fails loud.
 * Plugin wires `(uid) => read template file → extractTemplateBody`.
 */
export type TemplateLoaderPort = (uid: string) => Promise<string | null>;

@injectable()
export class GroundingExecutor {
  private readonly frontmatterService: FrontmatterService;
  private readonly fileReader: IFileSystemReader;
  private readonly fileWriter: IFileSystemWriter;
  private readonly serviceRegistry: ServiceRegistry;
  private readonly classLabelToUid?: ClassLabelToUidResolver;
  private readonly refToFolder?: RefToFolderResolver;
  private readonly refToFrontmatter?: RefToFrontmatterResolver;
  private readonly workflowResolver?: WorkflowResolverPort;
  private readonly groundingLoader?: GroundingLoaderPort;
  private readonly templateLoader?: TemplateLoaderPort;
  private readonly namedQueryRunner?: NamedQueryRunnerPort;
  // Ticket 534a7a46 — the property's declared `exo__Property_range`, so the two
  // write paths of this executor type a YAML scalar by the DECLARATION the way
  // `cli create` / `cli set-property` have since ticket 2227d660 (CLI↔UI parity
  // #3417). A port rather than a store: this class owns no triple store, and
  // every other TBox-derived lookup it performs is already injected the same way.
  private readonly declaredRanges?: DeclaredRangesResolver;
  private readonly clock: IClock;
  private readonly uidGen: IUidGenerator;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    fileReader: IFileSystemReader,
    fileWriter: IFileSystemWriter,
    serviceRegistry: ServiceRegistry,
    // Issue #3220 — optional. When omitted (tests, CLI, headless runners) the
    // executor preserves its prior label-form behaviour for class refs that
    // arrived non-canonical. The Obsidian plugin injects a metadata-cache-
    // backed implementation so production create_instance always emits UID-form.
    classLabelToUid?: ClassLabelToUidResolver,
    options?: {
      clock?: IClock;
      uidGenerator?: IUidGenerator;
      // RFC 36347daf Phase 2 — workflow_transition deps. When absent, the
      // dispatch returns a clear error rather than silently no-op'ing.
      workflowResolver?: WorkflowResolverPort;
      groundingLoader?: GroundingLoaderPort;
      // Subproject 17f58ebe Веха 3 — load exotemplate__Template body by UID for
      // `body_template` groundings that reference a template via `templateRef`.
      templateLoader?: TemplateLoaderPort;
      // RFC 78c2b7d0 C4 — read-side value-source for property_set
      // `targetValueQuery`. When absent, such groundings fail loud.
      namedQueryRunner?: NamedQueryRunnerPort;
      // T1 "Create Instance" (project bbe40f8c) — resolve `$isDefinedByFolder`
      // target-folder token to the chosen ontology's folder. When absent,
      // create_instance falls back to the host folder (never fails).
      refToFolder?: RefToFolderResolver;
      // req c03f9e3e — per-ontology efforts routing. Resolve a bare ref to that
      // asset's frontmatter for the SECOND hop of `targetRefProperty`. When
      // absent, the two-hop resolver yields nothing (no routing, no failure).
      refToFrontmatter?: RefToFrontmatterResolver;
      // Ticket 534a7a46 — declared-range typing for the scalars this executor
      // writes. When absent (tests, headless runners, any caller without a TBox
      // source) both write paths stay BYTE-IDENTICAL to their pre-ticket output:
      // fail-open by construction, so a vault with no mounted TBox keeps working.
      declaredRanges?: DeclaredRangesResolver;
      // Issue #4601 — the wait between re-reads of a file that read back
      // empty (see `readPastEmptyGap`). Injectable so a test drives the
      // re-read ladder without real timers; defaults to `setTimeout`.
      sleep?: (ms: number) => Promise<void>;
    },
  ) {
    this.frontmatterService = new FrontmatterService();
    this.fileReader = fileReader;
    this.fileWriter = fileWriter;
    this.serviceRegistry = serviceRegistry;
    this.classLabelToUid = classLabelToUid;
    this.refToFolder = options?.refToFolder;
    this.refToFrontmatter = options?.refToFrontmatter;
    this.workflowResolver = options?.workflowResolver;
    this.groundingLoader = options?.groundingLoader;
    this.templateLoader = options?.templateLoader;
    this.namedQueryRunner = options?.namedQueryRunner;
    this.declaredRanges = options?.declaredRanges;
    this.clock = options?.clock ?? liveClock();
    this.sleep =
      options?.sleep ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.uidGen = options?.uidGenerator ?? liveUidGenerator();
  }

  /**
   * Execute a grounding action on the target asset.
   *
   * @param grounding - The grounding definition to execute
   * @param targetIRI - IRI of the target asset
   * @param targetFilePath - File path of the target asset in the vault
   * @param userInput - Optional user input for service_call groundings
   * @param createdInstancePath - req c0122d7f. Vault-relative path of an asset
   *   created by an EARLIER step of an enclosing composite, made available to
   *   the `createdInstance` substitution token. Only the composite executor
   *   passes it; the two external call sites (CommandExecutionFlow, CLI
   *   `apply`) invoke a top-level grounding where nothing has been created yet
   *   and correctly leave it undefined.
   * @returns ExecutionResult indicating success or failure
   */
  async execute(
    grounding: GroundingDefinition,
    targetIRI: string,
    targetFilePath: string,
    userInput?: UserInput,
    createdInstancePath?: string,
  ): Promise<ExecutionResult> {
    try {
      switch (grounding.type) {
        case GroundingType.PROPERTY_SET:
          return await this.executePropertySet(
            grounding,
            targetIRI,
            targetFilePath,
            userInput,
          );

        case GroundingType.PROPERTY_DELETE:
          return await this.executePropertyDelete(
            grounding,
            targetFilePath,
          );

        case GroundingType.PROPERTY_REPLACE:
          return await this.executePropertyReplace(
            grounding,
            targetIRI,
            targetFilePath,
            userInput,
          );

        case GroundingType.COMPOSITE:
          return await this.executeComposite(
            grounding,
            targetIRI,
            targetFilePath,
            userInput,
            0,
            createdInstancePath,
          );

        case GroundingType.SERVICE_CALL:
          return await this.executeServiceCall(
            grounding,
            targetIRI,
            targetFilePath,
            userInput,
          );

        case GroundingType.CREATE_INSTANCE:
          return await this.executeCreateInstance(
            grounding,
            targetIRI,
            targetFilePath,
            userInput,
            createdInstancePath,
          );

        case GroundingType.PROPERTY_APPEND:
          return await this.executePropertyAppend(
            grounding,
            targetIRI,
            targetFilePath,
            userInput,
          );

        case GroundingType.PROPERTY_INCREMENT:
          return await this.executePropertyIncrement(
            grounding,
            targetFilePath,
          );

        case GroundingType.PROPERTY_SHIFT:
          return await this.executePropertyShift(
            grounding,
            targetFilePath,
          );

        case GroundingType.SPARQL_UPDATE:
          return {
            success: false,
            error:
              "sparql_update grounding not yet implemented. Use property_set/property_delete instead.",
          };

        case GroundingType.WORKFLOW_TRANSITION:
          return await this.executeWorkflowTransition(
            grounding,
            targetIRI,
            targetFilePath,
            userInput,
            createdInstancePath,
          );

        case GroundingType.BODY_TEMPLATE:
          return await this.executeBodyTemplate(
            grounding,
            targetIRI,
            targetFilePath,
            userInput,
          );

        default:
          return {
            success: false,
            error: `Unknown grounding type: ${(grounding as GroundingDefinition).type}`,
          };
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // -- Private: Grounding Type Implementations --

  /**
   * req 454ccedf (ticket 533856e4) — the last-modified invariant is a property
   * of the EXECUTOR, not of the data. Every mutating grounding branch passes
   * the content it is about to write through here, so `exo__Asset_updatedAt`
   * records the modification whether or not the command's grounding carries
   * the data-side "Bump updatedAt" step (`49e00287`): 19 of the 74 cliName'd
   * commands mutate through a single non-composite grounding and never bumped
   * (`set-parent`, `set-criticality-*`, `archive`, `shift-day-*`, …). The
   * plugin executes buttons through this same executor, so CLI/UI parity holds
   * by construction.
   *
   * Four deliberate NON-stamps keep the stamp an invariant rather than noise:
   *   - `updated === original` — the write would leave the file byte-identical
   *     (property_set to the value already on disk, property_append of an
   *     alias already present, property_delete of an absent key). An idempotent
   *     re-apply must not manufacture a spurious ExoSync delta — the same rule
   *     `remove-property` follows ("bumps only when a change occurs"). ⚠ The
   *     predicate is on BYTES, not semantics: `votes: 3` re-set as `"3"`, or a
   *     list re-serialised with different indentation, IS a change and stamps.
   *   - the branch's OWN target property is `exo__Asset_updatedAt` (the
   *     composite step `49e00287` writes `$nowLocal`): that explicit write IS
   *     the stamp; writing a second one would only risk a one-second skew
   *     between two writers of the same key.
   *   - the mutated content has no frontmatter block (a plain-markdown
   *     `body_template` target): the executor does not invent one.
   *   - refusals return BEFORE any write and the composite rollback restores
   *     the pre-composite bytes verbatim — neither reaches this helper.
   *
   * Value shape is `DateFormatter.toLocalTimestamp(clock.now())` —
   * `YYYY-MM-DDTHH:mm:ss`, exactly what `$nowLocal` and `create_instance`
   * write — from the injected clock, so tests pin it.
   */
  private stampUpdatedAt(
    original: string,
    updated: string,
    targetProperty?: string,
  ): string {
    if (updated === original) return updated;
    if (
      targetProperty !== undefined &&
      canonicalYamlKey(FrontmatterService.normalizeIRI(targetProperty)) ===
        "exo__Asset_updatedAt"
    ) {
      return updated;
    }
    if (!this.frontmatterService.parse(updated).exists) return updated;
    return this.frontmatterService.updateProperty(
      updated,
      "exo__Asset_updatedAt",
      DateFormatter.toLocalTimestamp(this.clock.now()),
    );
  }

  /**
   * Issue #4601 — a read that does not take an EMPTY file at its word.
   *
   * A zero-length read of a file that exists is not evidence of an empty
   * asset. A writer that rewrites a file in place (`open(O_TRUNC)`, then
   * `write`) leaves it EMPTY between the two calls, and a reader landing in
   * that window gets "" for a file that is whole a moment later.
   *
   * So an empty read is taken again after a short wait — long enough for the
   * other writer to finish (see `EMPTY_TARGET_REREAD_DELAYS_MS`). What comes
   * back after the last wait is returned as it is, empty or not: the callers
   * differ in what an empty file means to them.
   *
   * Used by the reads whose result decides what gets written: the
   * read-modify-write steps (through `readTargetForMutation`), the composite's
   * rollback snapshot, the service_call snapshot, and the `$target` reads of
   * `create_instance`. One such read stays plain on purpose — the comparison
   * read in `stampServiceCallTarget`, where "" ends in no write.
   *
   * ⚠ Scope, stated so nobody reads more into it: this closes the EMPTY read.
   * A read that lands inside the other writer's `write` call returns a PREFIX
   * of the file (measured on files of 20 kB and up); that form still parses
   * and is not detected here.
   */
  private async readPastEmptyGap(filePath: string): Promise<string> {
    let content = await this.fileReader.readFile(filePath);
    for (const delayMs of EMPTY_TARGET_REREAD_DELAYS_MS) {
      if (content.length > 0) return content;
      await this.sleep(delayMs);
      content = await this.fileReader.readFile(filePath);
    }
    return content;
  }

  /**
   * Issue #4601 — the READ half of every read-modify-write step: the target
   * read past the empty gap, and REFUSED if it is still empty.
   *
   * A step builds what it writes from what it read. On "" most of them
   * rebuilt the asset from nothing: `updateProperty` opens a fresh frontmatter
   * block holding only the step's own key (`property_set`, `property_append`,
   * `property_increment`, both class flips), `property_delete` writes the
   * emptiness back, `body_template` writes a body with no frontmatter. That is
   * how `apply set-label` next to an in-place writer left exactly `aliases` +
   * `exo__Asset_updatedAt` behind: its append step read "" and wrote a block
   * holding those two keys (its own, and the executor's last-modified stamp).
   * Three branches already refused such input without writing
   * (`property_replace`, `property_shift`, `workflow_transition`); for them
   * the change is the re-read and the wording of the refusal.
   *
   * The refusal costs no asset anything: an asset is never zero bytes (it
   * carries at least its uid), and a step that mutates a property or a body
   * has nothing to act on in an empty file.
   */
  private async readTargetForMutation(filePath: string): Promise<string> {
    const content = await this.readPastEmptyGap(filePath);
    if (content.length > 0) return content;
    throw new Error(
      `Target file "${filePath}" reads back empty (0 bytes). An asset is never empty, ` +
        `so it is either being rewritten by another process or has lost its content; ` +
        `refusing to build its frontmatter from an empty read (issue #4601). ` +
        `This step wrote nothing — check the file and re-run the command.`,
    );
  }

  private async executePropertySet(
    grounding: GroundingDefinition,
    targetIRI: string,
    filePath: string,
    userInput?: UserInput,
  ): Promise<ExecutionResult> {
    if (!grounding.targetProperty) {
      return { success: false, error: "property_set requires targetProperty" };
    }

    // req faf269bf Scenario 2 — the two TARGET addressings are mutually
    // exclusive. `targetsCreatedInstance` says "write into the asset the
    // previous step created"; `targetQuery` says "write into the asset this
    // query finds". Both set = an ambiguity the engine must NOT arbitrate
    // silently, so refuse before doing any work (nothing is written).
    if (
      grounding.targetQuery !== undefined &&
      grounding.targetsCreatedInstance === true
    ) {
      return {
        success: false,
        error:
          "property_set: targetQuery and targetsCreatedInstance are mutually exclusive (both address the step's TARGET — pick one).",
      };
    }

    // req 67f4d6b7 — find-or-create: link the asset targetValueQuery finds, or
    // create one with the referenced create_instance grounding and link that.
    if (grounding.createWhenEmpty !== undefined) {
      return this.executeFindOrCreate(grounding, targetIRI, filePath, userInput);
    }

    // RFC 31c1a0be Phase 5a — typed predicates only.
    // Multiple typed predicates simultaneously = fail-loud (RFC §4 cardinality).
    // RFC 78c2b7d0 C4 — `targetValueQuery` joins the mutually-exclusive set as a
    // fourth value-source (read-side NamedQuery computes the write value).
    let effectiveValue: string | undefined;
    const typedFieldsSet = [
      grounding.targetValueRef !== undefined,
      grounding.targetValueLiteral !== undefined,
      grounding.targetValueSubstitution !== undefined,
      grounding.targetValueQuery !== undefined,
    ].filter(Boolean).length;
    if (typedFieldsSet > 1) {
      return {
        success: false,
        error:
          "property_set: more than one of targetValueRef/targetValueLiteral/targetValueSubstitution/targetValueQuery set (cardinality 0..1 each, mutually exclusive)",
      };
    }
    if (grounding.targetValueRef !== undefined) {
      effectiveValue = `"[[${grounding.targetValueRef}]]"`;
    } else if (grounding.targetValueLiteral !== undefined) {
      effectiveValue = grounding.targetValueLiteral;
    } else if (grounding.targetValueSubstitution !== undefined) {
      effectiveValue = grounding.targetValueSubstitution;
    } else if (grounding.targetValueQuery !== undefined) {
      // RFC 78c2b7d0 C4 — read-side value-source (CQRS bridge). Run the
      // referenced NamedQuery read-only with `$currentAsset` = the target IRI,
      // and use its scalar result as the property value. IRI scalars are
      // wrapped as a wikilink (`"[[<name>]]"`) — matching `targetValueRef`
      // semantics — so a query selecting an entity reference (e.g. the archive
      // ontology in C5) yields a resolvable link; literal scalars pass through.
      const queryValueResult = await this.resolveTargetValueQuery(
        grounding.targetValueQuery,
        targetIRI,
      );
      if (!queryValueResult.success) {
        return queryValueResult;
      }
      effectiveValue = queryValueResult.value;
    } else {
      return {
        success: false,
        error:
          "property_set requires one of targetValueRef/targetValueLiteral/targetValueSubstitution/targetValueQuery",
      };
    }

    // RFC-028 Findings 3+4 (extended for named $input.<key> keys, Issue #3779):
    // fail loudly when the value TEMPLATE references an input that was not
    // provided. Checked against `effectiveValue` (the template) — NOT the
    // substituted output — so a value that legitimately RESOLVES to free text
    // containing a "$input"/"$value" substring (e.g. relabel to
    // "Fix $input handling") is never mis-flagged (#3779 code-review MEDIUM).
    const missingHint = missingInputHint(effectiveValue, userInput);
    if (missingHint !== null) {
      return {
        success: false,
        error: missingInputError(missingHint),
      };
    }

    // req b06129dc (ticket 52199c53) — a `targetValueRef` fed from the user's
    // input (`$input.parent`, `$input.blocker`) is a REFERENCE by contract: the
    // executor wraps it as `"[[<ref>]]"` itself (above), so an input that
    // arrives already wrapped — `[[uid]]`, `[[uid|alias]]`, `"[[uid]]"`, the
    // form one copies out of another frontmatter — used to become the broken
    // `"[[[[uid]]]]"` at rc 0. Unlike `targetValueSubstitution` (req 29e0d1b6,
    // where the value may legitimately be free text and a `[[` is ambiguous),
    // a `[[` inside a targetValueRef input has exactly one possible meaning, so
    // it is normalised — through `extractAssetReference`, the SAME function
    // every reader uses to resolve a stored reference — rather than refused.
    //
    // The residue check runs on the value after ONE unwrap of the OUTER quotes
    // and brackets but BEFORE the alias strip: `extractAssetReference` drops
    // everything after the first `|`, so checking its output would let
    // `[[uid|alias]] see also` and `[[uid|alias]] [[other]]` through as
    // "[[uid]]" (PR #4242 review MEDIUM). Any `[[` / `]]` left at that point
    // (nested brackets, a link inside prose) is not a reference and is refused
    // loudly; so is an empty input (it used to be written as `"[[]]"`).
    // Runs AFTER the missing-input gate above: the gate reads the TEMPLATE, so
    // an absent `$input.<key>` keeps its own, more specific, refusal. Static
    // refs (no `$…` token) take the generic path and are byte-identical.
    const isInputRef =
      grounding.targetValueRef !== undefined &&
      /\$/.test(grounding.targetValueRef);
    let substitutedValue: string;
    // #4424 — the ORIGIN of the value, recorded WHERE THE VALUE IS PRODUCED.
    // Everything below the write site sees one `string`, so origin cannot be
    // recovered there: an author's `["[[ems__Task]]"]` and a user's
    // `["not a list"` are the same bytes to any shape test. The flag is
    // consumed by the serialisation step after the unquoted-wikilink guard.
    let substitutionApplied = false;
    if (isInputRef) {
      const resolvedRef = this.substituteVariables(
        grounding.targetValueRef as string,
        targetIRI,
        userInput,
      );
      const unwrapped = resolvedRef
        .trim()
        .replace(/^["']|["']$/g, "")
        .replace(/^\[\[|\]\]$/g, "");
      const bareRef = /\[\[|\]\]/.test(unwrapped)
        ? null
        : extractAssetReference(resolvedRef)?.trim() || null;
      if (bareRef === null) {
        return {
          success: false,
          error:
            `property_set: asset-reference value ${JSON.stringify(resolvedRef)} for ` +
            `${grounding.targetProperty} is not a single reference — pass a BARE uid ` +
            `(or one [[uid]] / [[uid|alias]] wikilink, which is unwrapped); nested ` +
            `brackets, a link inside prose or an empty value would be written as a ` +
            `broken link.`,
        };
      }
      substitutedValue = `"[[${bareRef}]]"`;
      // ⛤ `substitutionApplied` stays FALSE here on purpose. This branch does
      // not hand through an author's YAML nor a user's scalar — the executor
      // itself built the final quoted wikilink two lines up, from a reference
      // normalised by `extractAssetReference`. Its contract (bare uid in,
      // `"[[uid]]"` out) belongs to req b06129dc; re-serialising the executor's
      // own output would put a second writer on that shape.
    } else {
      substitutedValue = this.substituteVariables(
        effectiveValue,
        targetIRI,
        userInput,
      );
      // `substituteVariables` is a pure string rewrite: a template carrying no
      // resolvable `$…` token comes back byte-identical (every branch of it is
      // a `.replace`). So inequality IS the mechanism "something was
      // substituted into this value", not a guess about the value's shape.
      //
      // ⛔ READ THIS BEFORE WIDENING THE DISCRIMINATOR. `targetValueQuery`
      // reaches this line too (its `effectiveValue` is the NamedQuery result),
      // and it stays out of the serialisation step below only because that
      // result carries no `$…` token — i.e. the exclusion rests on a MEASURED
      // INVARIANT OF THE CORPUS (2026-10-02: 4 live `targetValueQuery`
      // carriers, all resolving to an asset reference), NOT on a guard. A query
      // that one day returns text containing a `$…` token flips this flag and
      // the value starts being serialised, which is a VISIBLE change (sudden
      // quoting), not a silent one. So if this discriminator is ever widened —
      // or `resolveTargetValueQuery` gains a literal-returning path — exclude
      // `targetValueQuery` STRUCTURALLY (it has its own contract, req
      // bbaa37e1) instead of letting the invariant carry it; an invariant goes
      // stale without announcing itself.
      substitutionApplied = substitutedValue !== effectiveValue;
    }

    // #4429 — nothing above checks the RESOLVED value for emptiness. The
    // missing-input gate reads the TEMPLATE, and `""` counts as PROVIDED there
    // (`v !== undefined && v !== null`), so a named input the user left blank
    // passes it; `$target.<prop>` and `targetValueQuery` can resolve to "" on
    // their own. `updateProperty` then writes `prop: ""` (or a bare `prop:` for a
    // non-string-scalar), silently blanking whatever was on disk.
    //
    // ⛤ Refusing here is NOT symmetry with the sibling grounding types — it is
    // PARITY WITH ANOTHER WRITER OF THE SAME FRONTMATTER KEY. `cli set-property`
    // already refuses an empty value fail-loud (req 501cdf2c,
    // `assertNonEmptyValue`): an empty string writes a junk key that LOOKS like a
    // successful clear, and a consumer branching on "does the property exist"
    // starts seeing it as present-with-an-empty-value. Clearing has its own path
    // (`property_delete` / `remove-property`). Until this guard the root CLI
    // command refused while THIS path — the one both the plugin button and `cli
    // apply` take — accepted (UI/CLI parity, #3417).
    //
    // ⛤ The parity defect is now closed 3 OF 3 (#4513, 2026-10-02). The writers
    // of this key were enumerated during the review of PR #4511 and the third
    // one — `createUpdatePropertyService` in
    // `packages/services/src/grounding-service-factories.ts`, which guarded only
    // `value === undefined` — carries the same strict `=== ""` refusal since
    // then. ⛔ Its axes do NOT live next to it: no workflow ever runs jest for
    // `packages/services` (`test-ci-batched.sh` drives exactly three configs —
    // obsidian-plugin, cli, core — and CI touches the package only through
    // `npm run build -w @kitelev/exocortex-services`), so axes placed there
    // would sit outside every gate. The suite itself is HEALTHY locally (57/57
    // on `474e9dd5`); it is unreachable, not broken. They sit in
    // `packages/cli/tests/unit/services/`, which `test-coverage-cli` gates.
    // Count the writers again before widening this claim — "3 of 3" is a
    // measurement, not an invariant.
    //
    // ⛤ AMENDED by req `5d2c7ede-b053-4dac-a667-7c4f5e4b22da` (issue #4516), in
    // the SAME change rather than left to drift: the two NEIGHBOURING empty
    // forms — `value: []` (writes a BARE `prop:`) and `value: null` — were the
    // residual half of this class, and they are now refused by the shared
    // `emptyPropertyValueForm`. ⛔ THIS writer is deliberately NOT among the
    // two that carry it, and the reason is a measurement: `substitutedValue` is
    // `string`-typed (see its declaration above), so neither form can reach
    // here at all — a widened guard would be a dead branch under a vacuous
    // axis. The `=== ""` refusal below is the whole of this path's share.
    //
    // ⛔ The predicate is STRICT (`=== ""`), NOT `trim() === ""`, and that is the
    // measured half: req 501cdf2c's sweep of all three canonical vaults (34 327
    // files / 331 263 keys, 2026-08-23) found **0** carriers of `key: ""` but
    // **15** of `key: " "` — `exo__PrintedLiteral_literal` (9) and
    // `exo__DisplayNameSpec_separator` (6). A trimming predicate would make those
    // two properties unwritable by this grounding.
    //
    // ⛤ The predicate is on the RAW substituted value, NOT its decoded form — the
    // opposite choice from `executePropertyAppend`'s guard, on purpose. There is
    // no comparison here and no "which element" ambiguity: the bytes are written
    // as they are, so the defect is exactly "a substitution produced nothing",
    // while a two-character `""` authored as `targetValueLiteral` is a deliberate
    // quoted-empty scalar. Nothing in the authored corpus uses that form
    // (measured on `packages/exoas-exocmd`, 2026-10-02: 0 empty value
    // expressions), so the boundary is named rather than the guard widened.
    // ⛔ Since ems__Bug 230bd5d6 (2026-12-05) the two OTHER writers of this key
    // refuse that very form through `emptyPropertyValueForm` (a quoted scalar
    // decoding to ""), so the writers disagree on exactly this one value. This
    // path is left as it was on purpose — its authored-literal contract is a
    // separate decision, not a side effect of that bug.
    //
    // The `targetValueRef` branch above never reaches this: an empty ref is
    // already refused there, with the more specific broken-link message.
    if (substitutedValue === "") {
      return {
        success: false,
        error:
          `property_set: the value for ${grounding.targetProperty} resolved to an empty ` +
          `value — refusing rather than writing a junk key that looks like a cleared ` +
          `property. To clear it, use property_delete (or the remove-property CLI verb).`,
      };
    }

    // Issue #3779: for string-semantic properties (`exo__Asset_label`,
    // `aliases`) a substitution-derived value (e.g. a relabel `$input.label`
    // = "Meeting: Q3") may contain YAML-significant characters. `updateProperty`
    // writes values verbatim (callers pre-format), so route the substituted
    // value through the same conservative quote-when-needed serializer the
    // create path uses (#3748/#3750). Idempotent: simple labels stay bare,
    // pre-quoted wikilinks pass through, only YAML-unsafe values get quoted.
    // Non-string-scalar properties (timestamps, refs) are untouched. The
    // property name is normalized to prefixed form first so a full-IRI-shaped
    // `targetProperty` still matches the string-scalar set (#3779 review LOW).
    // ⛤ Both the string-scalar lookup AND the physical write key must use the
    // CANONICAL key (req 869561bf): `STRING_SCALAR_PROPERTIES` holds `aliases`,
    // not `exo__Asset_aliases`, and Obsidian reads aliases only from `aliases:`.
    // Before this, the lookup ran on the merely-normalized name (missing the
    // string semantics for the prefixed spelling) and `updateProperty` received
    // the RAW `grounding.targetProperty` (writing a literal, dead key).
    const normalizedTargetProperty = FrontmatterService.normalizeIRI(
      grounding.targetProperty,
    );
    const canonicalTargetProperty = canonicalYamlKey(normalizedTargetProperty);
    // Ticket 534a7a46 — declared-range typing, GATED on the declaration actually
    // typing something. The gate is load-bearing, not defensive: `updateProperty`
    // writes verbatim because callers pre-format, so routing an UNTYPED value
    // through `serializeYamlScalar` would let the shape guards inside
    // `needsYamlQuoting` quote a deliberate flow array (`["[[ems__Task]]"]`, the
    // multi-class convert value) on its leading `[` and an already-quoted
    // wikilink on its leading `"`. With no typing range the expression below is
    // byte-identical to the pre-ticket one.
    //
    // ⛤ `iriToObsidianName` here is DEFENSIVE, and saying so is the point: on
    // every path that goes through `CommandResolver` this field has ALREADY been
    // put in `<prefix>__<Name>` form by the same namespace-registry inverse
    // (`getObsidianName` → `iriToObsidianName(obj.value) ?? obj.value`,
    // CommandResolver.ts:3696), so `iriToObsidianName` returns null and the
    // fallback below is what runs. It is kept because `execute()` is public and a
    // hand-built grounding can carry the IRI form (probed 2026-09-20: the range
    // then resolves and the scalar is typed, while the write key degrades to the
    // raw IRI — a pre-existing defect of that unreachable shape, raised
    // separately rather than adopted here).
    //
    // ⛔ What is NOT defensive is the inverse inside the RESOLVER
    // (`DeclaredRangesResolver`): there the key is derived from a definition's
    // label, which the converter emits as a symbolic IRI in 478 of 485 cases, and
    // reversing it through a static nine-namespace prefix map would resolve 23 of
    // the 104 typing definitions measured on vault-exodev and silently miss the
    // other 81 — flow, pmi, person, team, bot, exodev. ⛤ Such a map no longer
    // exists in this repository (retired by ticket 6572f3f3 / req 38e3f174); the measurement is
    // kept because it is WHY the shared inverse is the right read, and axes
    // K1 / K4 pin it. The `STRING_SCALAR_PROPERTIES` lookup keeps using the canonical
    // key, unchanged.
    const rangeLookupKey =
      iriToObsidianName(grounding.targetProperty) ?? normalizedTargetProperty;
    const declaredRange = this.declaredRanges
      ? (await this.declaredRanges([rangeLookupKey])).get(rangeLookupKey)
      : undefined;
    const isStringScalarProperty = STRING_SCALAR_PROPERTIES.has(
      canonicalTargetProperty,
    );
    const valueToWrite =
      scalarTypingForRange(declaredRange) !== undefined
        ? serializeYamlScalar(
            substitutedValue,
            isStringScalarProperty,
            declaredRange,
          )
        : isStringScalarProperty
          ? serializeYamlScalar(substitutedValue, true)
          : substitutedValue;

    // ⛤ The WRITE KEY is not decided here. `FrontmatterService.updateProperty`
    // canonicalises on entry, so every writer that reaches the primitive — this
    // step, its `property_delete` / `property_append` / `property_increment` /
    // `property_shift` siblings, the `service_call` twins in
    // `packages/services`, and the plugin — gets the same key without each
    // call site repeating the rule. Deciding it per-call-site is exactly the
    // shape of defect this requirement removes. The canonical name is still
    // needed HERE, but only for the `STRING_SCALAR_PROPERTIES` lookup above:
    // `updateProperty` serialises without `quoteScalars`, so the string
    // semantics for `aliases` have to be applied by the caller.

    // req 29e0d1b6 — refuse an UNQUOTED wikilink instead of writing it.
    //
    // `updateProperty` writes the value VERBATIM, so a bare `[[uid]]` lands in
    // the frontmatter unquoted — which YAML parses as a flow SEQUENCE, not a
    // string. `NoteToRDFConverter` then emits the object as a LITERAL, and the
    // asset silently drops out of every join on that property. Nothing fails:
    // the command reports success and `repairFolder` (whose resolver tolerates
    // both shapes) even relocates the file, so the two parsers disagree with no
    // error surfacing anywhere. That silent literal is the worst of the three
    // possible outcomes, and today it is the only one that LOOKS like success.
    //
    // We refuse loudly rather than normalize: normalizing (accepting `[[uid]]`,
    // `"[[uid]]"` and a bare uid alike) would fix the symptom while HIDING the
    // asymmetry between the two value-source contracts —
    //   - `targetValueSubstitution` writes the substituted value verbatim, so a
    //     reference must arrive ALREADY quoted (`"\"[[uid]]\""` from the CLI;
    //     the plugin's ReferencePicker commits exactly that via
    //     `toReferenceWikilink`), and
    //   - `targetValueRef` takes a BARE uid because the executor wraps it here.
    // The asymmetry is the actual source of confusion; a loud refusal teaches
    // it. String-scalar properties (label/aliases) are unaffected — they go
    // through `serializeYamlScalar`, which quotes them before this check.
    if (isUnquotedWikilink(valueToWrite)) {
      return {
        success: false,
        error:
          `property_set: value ${valueToWrite} is an UNQUOTED wikilink — YAML reads it as a flow ` +
          `sequence, so the graph would receive a literal instead of a link (silent data loss). ` +
          `Pass the QUOTED form for a substituted reference (the quotes are part of the string, ` +
          `e.g. --input '{"<key>":"\\"[[<uid>]]\\""}'), or use targetValueRef, which takes a BARE ` +
          `uid and wraps it itself.`,
      };
    }

    // #4424 (follow-up of #4405) — a SUBSTITUTED value on an untyped,
    // non-string-semantic property is serialised; an AUTHORED one is not.
    //
    // `updateProperty` writes verbatim, so before this step a user's
    // `$input.note` = `PR #42 merged` landed bare and every YAML reader took
    // `PR` and treated ` #42 merged` as a comment — silent truncation at rc 0.
    // Routing the whole untyped branch through `serializeYamlScalar` is the
    // fix that was implemented, MEASURED WRONG and reverted: it quotes the
    // deliberate flow array `["[[ems__Task]]"]` of the multi-class convert
    // path on its leading `[` (axis K13 of req 675cb0ab). Both values are
    // plain strings at the write site; what differs is where they came from,
    // which is why the discriminator is recorded at production (above) and not
    // derived here from the bytes.
    //
    // Three conditions, each load-bearing:
    //  - `substitutionApplied` — an authored literal is YAML the author wrote;
    //    req 675cb0ab's last scenario requires it verbatim and K13 / K14 pin
    //    it. This clause is what keeps them byte-identical.
    //  - no declared typing range — a typed value is already serialised by the
    //    branch above, with the range forwarded (ticket 534a7a46).
    //  - not string-semantic — `exo__Asset_label` / `aliases` are already
    //    serialised above with `quoteAmbiguousScalars`, which is STRICTLY
    //    stronger than the call here; applying it twice would be a no-op but
    //    would also make two steps responsible for one property.
    //
    // ⛔ Placed AFTER the req 29e0d1b6 guard above, and the order is the
    // requirement, not a preference: `serializeYamlScalar` quotes a bare
    // `[[uid]]` on its leading `[`, so serialising FIRST makes
    // `isUnquotedWikilink` blind and turns that req's loud refusal into a
    // successful write (measured on the first attempt: axis B4 of
    // `GroundingExecutor.updatedat-stamp.test.ts` went red).
    //
    // ⛤ Radius, measured on the live graph 2026-10-02 (vault-exodev, 668 322
    // triples): of the 34 `property_set` value-sources — targetValueRef 18,
    // targetValueSubstitution 8, targetValueLiteral 4, targetValueQuery 4 —
    // exactly NINE reach this branch with a substitution: the 8
    // `targetValueSubstitution` groundings (each references a
    // `SubstitutionToken` asset that `CommandResolver` dereferences to its
    // label, so the executor receives `$nowLocal` ×5, `$today`, `$todayStart`,
    // `$target`) plus `f79e2d7d` (`targetValueLiteral: $input.label`, which is
    // string-semantic and keeps going through the branch above). All nine
    // remain byte-identical — a timestamp, a date and an `obsidian://` IRI all
    // pass `needsYamlQuoting` bare (their colons are followed by digits or
    // `/`, never whitespace). So the authored corpus changes by zero bytes and
    // what this closes is the user-text channel: `$input.<key>` free text, and
    // any grounding authored in a user's own vault.
    //
    // `targetValueQuery` is deliberately NOT included. Its value is computed by
    // a NamedQuery, not substituted — the flag above is false for it and this
    // step leaves it alone, exactly as today. Its own contract is req bbaa37e1,
    // and the 4 live carriers all resolve to an asset reference, which
    // `resolveTargetValueQuery` already emits as `"[[…]]"`. Widening to it
    // would be the symmetry-as-argument that produced too broad a predicate
    // once already (integration-test-revert-verify §A27).
    const writtenValue =
      substitutionApplied &&
      scalarTypingForRange(declaredRange) === undefined &&
      !isStringScalarProperty
        ? // the guarded value, not `substitutedValue`: in this branch the two
          // are the same string (it IS the `else` of the ternary above), and
          // naming the guarded one keeps "serialise what the guard passed"
          // readable as the single relation it is.
          serializeYamlScalar(valueToWrite)
        : valueToWrite;

    // req faf269bf Scenarios 1+3 — resolve WHICH asset this step writes into.
    // Absent `targetQuery` (every existing grounding) keeps `filePath` exactly
    // as handed in — click-target, or the created instance when the composite
    // threaded it — so prior behaviour is byte-identical (Scenario 4).
    let effectiveFilePath = filePath;
    if (grounding.targetQuery !== undefined) {
      const targetPathResult = await this.resolveTargetQuery(
        grounding.targetQuery,
        targetIRI,
      );
      if (!targetPathResult.success) {
        return targetPathResult;
      }
      effectiveFilePath = targetPathResult.path;
    }

    const content = await this.readTargetForMutation(effectiveFilePath);
    const updated = this.stampUpdatedAt(
      content,
      this.frontmatterService.updateProperty(
        content,
        grounding.targetProperty,
        writtenValue,
      ),
      grounding.targetProperty,
    );
    await this.fileWriter.updateFile(effectiveFilePath, updated);

    return { success: true };
  }

  /**
   * req faf269bf — resolve a `property_set` `targetQuery` to the vault-relative
   * path of the asset the step must write INTO, via the read-side
   * {@link NamedQueryRunner}. Auto-injects `$currentAsset` = the click-target
   * IRI, so a reified link is found FROM one of its ends.
   *
   * Fail-loud on every degraded path, and — critically — the click-target is
   * NEVER a fallback (Scenario 3): a query that matches nothing means the
   * intended target does not exist, and writing to the click-target instead
   * would silently put the value on the wrong asset.
   *
   * Mirrors {@link resolveTargetValueQuery}'s structure; the difference is what
   * is extracted — the RAW `iri` (converted to a path) rather than the
   * reverse-mapped display name, because a basename cannot address a file.
   */
  private async resolveTargetQuery(
    queryUid: string,
    targetIRI: string,
  ): Promise<
    { success: true; path: string } | { success: false; error: string }
  > {
    if (!this.namedQueryRunner) {
      return {
        success: false,
        error:
          "property_set targetQuery requires NamedQueryRunner injection (options.namedQueryRunner). Wire the plugin/CLI before using this target-source.",
      };
    }
    let scalar;
    try {
      scalar = await this.namedQueryRunner.runScalar(queryUid, {
        currentAsset: targetIRI,
      });
    } catch (error) {
      return {
        success: false,
        error: `property_set targetQuery: NamedQuery '${queryUid}' failed — ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (scalar === null) {
      return {
        success: false,
        error: `property_set targetQuery: NamedQuery '${queryUid}' matched no asset (empty result set) — refusing to fall back to the click-target.`,
      };
    }
    if (scalar.kind !== "iri") {
      return {
        success: false,
        error: `property_set targetQuery: NamedQuery '${queryUid}' returned a literal ('${scalar.value}'), not an asset reference — a target must be an asset.`,
      };
    }
    if (scalar.iri === undefined) {
      return {
        success: false,
        error: `property_set targetQuery: NamedQuery '${queryUid}' returned an asset reference without its source IRI, so its file path cannot be resolved.`,
      };
    }
    const path = iriToVaultPath(scalar.iri);
    if (path === null) {
      return {
        success: false,
        error: `property_set targetQuery: NamedQuery '${queryUid}' matched '${scalar.iri}', which is not a vault asset IRI (no resolvable file path).`,
      };
    }
    return { success: true, path };
  }

  /**
   * req 67f4d6b7-c7a3-4491-8f9c-30251070c018 — find-or-create for `property_set`.
   *
   * `targetValueQuery` runs read-only with `$currentAsset` = the click-target:
   *   - an asset → the step writes the link to it (the same `"[[<name>]]"` form
   *     the plain `targetValueQuery` path writes) and `createWhenEmpty` is NOT
   *     executed;
   *   - no row → `createWhenEmpty` (a `create_instance` grounding) executes
   *     against the same click-target, and the step writes the link to the asset
   *     it created; the created path is reported in `createdPaths`. When that
   *     write fails, the created file is deleted — no orphan is left;
   *   - a literal → refused: find-or-create links an asset, and nothing is
   *     created on a value that is not one.
   * Every refusal returns BEFORE the click-target is written.
   *
   * The write itself is the ordinary `property_set` path with the found / created
   * asset as a static `targetValueRef`, so the value's form, the updatedAt stamp
   * and every guard of that path apply unchanged.
   */
  private async executeFindOrCreate(
    grounding: GroundingDefinition,
    targetIRI: string,
    filePath: string,
    userInput?: UserInput,
  ): Promise<ExecutionResult> {
    const create = grounding.createWhenEmpty as GroundingDefinition;
    const queryUid = grounding.targetValueQuery ?? "";
    if (queryUid === "") {
      return {
        success: false,
        error:
          "property_set: createWhenEmpty requires targetValueQuery (the query that finds the asset to link). Nothing was written.",
      };
    }
    if (
      grounding.targetValueRef !== undefined ||
      grounding.targetValueLiteral !== undefined ||
      grounding.targetValueSubstitution !== undefined
    ) {
      return {
        success: false,
        error:
          "property_set: createWhenEmpty takes its value from targetValueQuery only — targetValueRef/targetValueLiteral/targetValueSubstitution must be absent. Nothing was written.",
      };
    }
    if (create.type !== GroundingType.CREATE_INSTANCE) {
      return {
        success: false,
        error: `property_set: createWhenEmpty must name a create_instance grounding — '${create.id}' is '${create.type}'. Nothing was written.`,
      };
    }
    if (!this.namedQueryRunner) {
      return {
        success: false,
        error:
          "property_set targetValueQuery requires NamedQueryRunner injection (options.namedQueryRunner). Wire the plugin/CLI before using this value-source.",
      };
    }
    let scalar;
    try {
      scalar = await this.namedQueryRunner.runScalar(queryUid, {
        currentAsset: targetIRI,
      });
    } catch (error) {
      return {
        success: false,
        error: `property_set targetValueQuery: NamedQuery '${queryUid}' failed — ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const linkOnly: GroundingDefinition = {
      ...grounding,
      createWhenEmpty: undefined,
      targetValueQuery: undefined,
    };
    if (scalar !== null) {
      if (scalar.kind !== "iri") {
        return {
          success: false,
          error: `property_set targetValueQuery: NamedQuery '${queryUid}' returned a literal ('${scalar.value}'), not an asset reference — find-or-create links an asset, so createWhenEmpty was not executed. Nothing was written.`,
        };
      }
      return this.executePropertySet(
        { ...linkOnly, targetValueRef: scalar.value },
        targetIRI,
        filePath,
        userInput,
      );
    }

    const created = await this.executeCreateInstance(
      create,
      targetIRI,
      filePath,
      userInput,
    );
    if (!created.success) {
      return {
        success: false,
        error: `property_set createWhenEmpty '${create.id}': ${created.error ?? "creation failed"}`,
      };
    }
    const createdPath = created.openPath;
    if (!createdPath) {
      return {
        success: false,
        error: `property_set createWhenEmpty '${create.id}': the create_instance step reported no created file.`,
      };
    }
    const createdName = createdPath
      .slice(createdPath.lastIndexOf("/") + 1)
      .replace(/\.md$/i, "");
    let written: ExecutionResult;
    try {
      written = await this.executePropertySet(
        { ...linkOnly, targetValueRef: createdName },
        targetIRI,
        filePath,
        userInput,
      );
    } catch (error) {
      written = {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!written.success) {
      try {
        await this.fileWriter.deleteFile(createdPath);
      } catch (deleteError) {
        LoggingService.error(
          `[GroundingExecutor] find-or-create: failed to delete the created asset ${createdPath} after the link write failed`,
          deleteError instanceof Error ? deleteError : new Error(String(deleteError)),
        );
      }
      return written;
    }
    return {
      ...written,
      createdPaths: [createdPath, ...(written.createdPaths ?? [])],
    };
  }

  /**
   * RFC 78c2b7d0 C4 — resolve a `property_set` `targetValueQuery` to its write
   * value via the read-side {@link NamedQueryRunner}. Auto-injects
   * `$currentAsset` = the target IRI; the scalar result is formatted as a
   * wikilink (IRI scalar) or passed through (literal scalar).
   *
   * Fail-loud on every degraded path — a `property_set` that cannot compute a
   * value MUST NOT silently write nothing:
   *   - runner not wired (tests/CLI/plugin missing the injection),
   *   - the NamedQuery throws (missing body, forbidden UPDATE keyword, parse
   *     error — all surfaced verbatim),
   *   - the query produced no scalar (empty result set / non-scalar shape).
   */
  private async resolveTargetValueQuery(
    queryUid: string,
    targetIRI: string,
  ): Promise<
    { success: true; value: string } | { success: false; error: string }
  > {
    if (!this.namedQueryRunner) {
      return {
        success: false,
        error:
          "property_set targetValueQuery requires NamedQueryRunner injection (options.namedQueryRunner). Wire the plugin/CLI before using this value-source.",
      };
    }
    let scalar;
    try {
      scalar = await this.namedQueryRunner.runScalar(queryUid, {
        currentAsset: targetIRI,
      });
    } catch (error) {
      return {
        success: false,
        error: `property_set targetValueQuery: NamedQuery '${queryUid}' failed — ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (scalar === null) {
      return {
        success: false,
        error: `property_set targetValueQuery: NamedQuery '${queryUid}' returned no scalar value (empty result set or non-scalar shape).`,
      };
    }
    const value =
      scalar.kind === "iri" ? `"[[${scalar.value}]]"` : scalar.value;
    return { success: true, value };
  }

  private async executePropertyDelete(
    grounding: GroundingDefinition,
    filePath: string,
  ): Promise<ExecutionResult> {
    if (!grounding.targetProperty) {
      return {
        success: false,
        error: "property_delete requires targetProperty",
      };
    }

    const content = await this.readTargetForMutation(filePath);
    const updated = this.stampUpdatedAt(
      content,
      this.frontmatterService.removeProperty(content, grounding.targetProperty),
      grounding.targetProperty,
    );
    await this.fileWriter.updateFile(filePath, updated);

    return { success: true };
  }

  private async executeComposite(
    grounding: GroundingDefinition,
    targetIRI: string,
    filePath: string,
    userInput: UserInput | undefined,
    depth: number,
    /**
     * req c0122d7f — the enclosing composite's most-recently-created asset, so
     * a NESTED composite can substitute an asset its PARENT created. Undefined
     * at the top level (nothing has been created yet).
     */
    inheritedCreatedPath?: string,
  ): Promise<ExecutionResult> {
    if (depth >= MAX_COMPOSITE_DEPTH) {
      return {
        success: false,
        error: `Composite grounding exceeded maximum depth of ${MAX_COMPOSITE_DEPTH}`,
      };
    }

    const steps = grounding.steps ?? [];
    if (steps.length === 0) {
      return { success: true };
    }

    // Capture state before execution for rollback. Read past the empty gap
    // (issue #4601): a snapshot taken while another process is mid-rewrite of
    // the file would be "", and a rollback has nothing to restore from that.
    // A file that does not exist still throws on the first read, as before.
    let originalContent: string | undefined;
    try {
      originalContent = await this.readPastEmptyGap(filePath);
    } catch {
      // File might not exist for service_call-only composites
    }

    const completedSteps: number[] = [];

    // Subproject 17f58ebe Веха 3 — track the most-recently-created asset's path
    // so a later step can write into THAT file (the created instance), not the
    // composite click-target.
    //
    // Two step kinds consume this thread (Issue #3867 extended it from the
    // original `body_template`-only form):
    //   1. `body_template` steps — ALWAYS thread (unchanged from Веха 3).
    //   2. any step that opts in via `exocmd__Grounding_targetsCreatedInstance`
    //      (Issue #3867) — e.g. a `property_set` in a `[create_instance,
    //      property_set]` composite that mutates the NEW asset (create task +
    //      move-to-backlog). Opt-in ⇒ default (flag absent) keeps operating on
    //      `filePath`, so existing composites are unchanged.
    // Both are gated on `lastCreatedPath` being set (a prior create_instance
    // step ran); with no create_instance, the step targets the click-target
    // exactly as before — a zero-regression addition. `targetIRI` is
    // intentionally NOT re-pointed: `$target` still resolves to the source
    // asset (link-back), and the just-created asset is not yet in the store.
    // ⛔ NOT seeded from `inheritedCreatedPath` — this variable feeds TWO
    // channels, and only one of them is ours:
    //   • TARGET channel (pre-existing, req b00acde4): `stepPath` below sends a
    //     `body_template` / `targetsCreatedInstance` step INTO this file.
    //   • VALUE channel (req c0122d7f): the `createdInstance` substitution.
    // Seeding it would silently re-point the TARGET channel inside a NESTED
    // composite — a step that used to write to the click-target (the parent's
    // creation being invisible to it) would start writing into the parent's
    // asset. That is a behaviour change to an already-shipped feature this PR
    // promises not to touch, so the inheritance is applied at the VALUE
    // hand-off only (see `executeStep` call below).
    let lastCreatedPath: string | undefined;

    // Issue #3918 — every asset written to disk by a create_instance step (and
    // by any nested composite step), collected purely for surfacing via
    // `apply --json`. Independent of `lastCreatedPath` (which drives step
    // targeting) — this is the read-only "what did the composite create?"
    // channel and does NOT set `openPath` (so plugin tab-open is unchanged).
    const createdPaths: string[] = [];

    try {
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const stepUsesCreatedPath =
          step.type === GroundingType.BODY_TEMPLATE ||
          step.targetsCreatedInstance === true;
        const stepPath =
          stepUsesCreatedPath && lastCreatedPath ? lastCreatedPath : filePath;
        const result = await this.executeStep(
          step,
          targetIRI,
          stepPath,
          userInput,
          depth + 1,
          // req c0122d7f — what an EARLIER step created, passed as a VALUE
          // source. Orthogonal to `stepPath` above, which is the step's TARGET:
          // a create_instance step writes a NEW file (stepPath = click-target)
          // while substituting the previously-created asset into one of its
          // properties.
          //
          // The parent's creation is inherited HERE and only here: this
          // argument reaches ResolverContext, never `stepPath`. Own creation
          // wins over the parent's once this composite has created something.
          lastCreatedPath ?? inheritedCreatedPath,
        );
        if (!result.success) {
          // Rollback completed steps: restore the click-target source content
          // AND (Issue #3921) delete any assets an earlier create_instance step
          // already wrote to disk, so a failing later step leaves no orphans.
          await this.rollback(
            originalContent,
            filePath,
            completedSteps,
            createdPaths,
          );
          return {
            success: false,
            error: `Composite step ${i} failed: ${result.error}`,
          };
        }
        // create_instance returns the new file's path — thread it to a later
        // body_template step.
        if (result.openPath) lastCreatedPath = result.openPath;
        // Issue #3918 — record it (and any nested-composite creations) for
        // surfacing. Additive only: the threading above is untouched.
        if (result.openPath) createdPaths.push(result.openPath);
        if (result.createdPaths && result.createdPaths.length > 0) {
          createdPaths.push(...result.createdPaths);
        }
        completedSteps.push(i);
      }

      // Ticket 3ea02b15 (#4211) — re-resolve ONCE, after every step has run. A
      // later step can MOVE an asset an earlier step created (`property_set` on
      // `exo__Asset_isDefinedBy` followed by `service_call repairFolder` is the
      // canonical shape), and the path recorded at creation time then 404s
      // inside the very same call. req 8eaae6a9 states the contract the caller
      // reads: "created[0].path resolves to a real file on disk". The path is
      // derived, the UUID-canon basename is not — so the basename is what the
      // lookup keys on.
      return {
        success: true,
        ...(createdPaths.length > 0
          ? { createdPaths: await this.resolveCreatedPaths(createdPaths) }
          : {}),
      };
    } catch (error) {
      // Issue #3921 — pass createdPaths so a mid-composite throw after an
      // earlier create_instance also cleans up the orphaned created asset.
      await this.rollback(
        originalContent,
        filePath,
        completedSteps,
        createdPaths,
      );
      return {
        success: false,
        error: `Composite execution failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private async executeServiceCall(
    grounding: GroundingDefinition,
    targetIRI: string,
    filePath: string,
    userInput?: UserInput,
  ): Promise<ExecutionResult> {
    // service_call uses targetProperty as serviceId (repurposed field)
    const serviceId = grounding.targetProperty;
    if (!serviceId) {
      return { success: false, error: "service_call requires targetProperty as serviceId" };
    }

    // Issue #4046 — mirror of the `executePropertySet` guard above. Both fields
    // address the step's TARGET, so both set = an ambiguity the engine must NOT
    // arbitrate silently. Before this fix `targetsCreatedInstance` was inert for
    // service_call, so the pair could not conflict; now that it re-points the
    // service's file, `targetQuery` (resolved ONLY inside executePropertySet)
    // would be silently dropped. Refuse before doing any work.
    if (
      grounding.targetQuery !== undefined &&
      grounding.targetsCreatedInstance === true
    ) {
      return {
        success: false,
        error:
          "service_call: targetQuery and targetsCreatedInstance are mutually exclusive (both address the step's TARGET — pick one).",
      };
    }

    // RFC-028 Finding 5: built-in Project→Task conversion. Vault grounding
    // `abdbdf09` ("Convert to task") dispatches serviceId="convertToTask".
    // The conversion only needs the target file and the frontmatter pipeline
    // already injected into this executor, so it is wired here inline rather
    // than through a separate conversion-service wrapper. Keeps starter-kit
    // groundings functional with a bare core ServiceRegistry (e.g. CLI usage,
    // tests).
    if (serviceId === "convertToTask") {
      return await this.executeConvertToTask(filePath);
    }

    // RFC-028 Finding 5 + RFC 918a2b65 Phase 4: production vault + starter-kit
    // groundings `abdbdf09` (Convert to task) and `e8c1d18a` (Convert to
    // project) ship with `serviceId = "updateProperty"` + typed
    // `targetValueRef` ∈ {ems__Task UUID, ems__Project UUID}. The grounding
    // schema overloads `targetProperty` as serviceId for service_call, so at
    // dispatch time we detect the class-flip intent from
    // (serviceId=updateProperty, targetValueRef=class UUID/label).
    //
    // `resolveClassFlipTarget` accepts both UUID-canon (post-#3165) and bare
    // label form (CommandResolver may have downgraded when class TBox file is
    // absent from resolution store, see #3220).
    //
    // ⛔ The example this comment used to give — Link-to-parent (`30b9e8d8`) —
    // NO LONGER EXISTS (measured 2026-10-02: absent from all three canonical
    // vaults, and `exoas-exocmd` returns 404 for it on `main`; the only copies
    // left are in stale `*-full` replicas snapshotted 2026-06-16). The BRANCH
    // it illustrated is still live and still needed: a grounding with this
    // serviceId but NO `targetValueRef` (property and value driven via
    // inputSchema + userInput) flows past this short-circuit into the
    // registered updateProperty service below. Of the 8 authored groundings
    // that dispatch `updateProperty` today, 6 take that path.
    if (serviceId === "updateProperty") {
      // RFC 918a2b65 Phase 4 — class-flip dispatch via typed `targetValueRef`
      // only. Legacy `targetValue` path removed after vault migration
      // (CQ4 legacyCount=0) and property asset 321b5623 deletion. The ref
      // accepts UUID-canon (post-#3165) or bare label (older stores without
      // TBox warm-up).
      const refClass = resolveClassFlipTarget(grounding.targetValueRef);
      if (refClass === "ems__Task") {
        return await this.executeConvertToTask(filePath);
      }
      if (refClass === "ems__Project") {
        return await this.executeConvertToProject(filePath);
      }
    }

    const service = this.serviceRegistry.get(serviceId);
    if (!service) {
      return {
        success: false,
        error: `Service not found: "${serviceId}". Registered services: ${this.serviceRegistry.getRegisteredIds().join(", ") || "none"}`,
      };
    }

    // Merge grounding.serviceCallPayload (JSON) as defaults into userInput.
    //
    // Issue #2999 (RFC 5a61a359 Phase C.0) + RFC 918a2b65 Phase 4: apply
    // substituteVariables to the payload's string values so vault groundings can reference
    // $target / $now / $today / $nowLocal / $input / $value inside JSON
    // string values. This unlocks the create-instance-from-prototype pattern:
    // a Grounding with
    //   serviceCallPayload: '{"prototype":"$target"}'
    // resolves $target to the current asset IRI, which `createAsset` then
    // writes as exo__Asset_prototype on the new instance. Substitution is
    // identical to the property_set path; JSON safety comes from substituting
    // into parsed string values, not into the JSON text (ems__Bug cb0e8c14).
    let mergedInput = userInput;
    // Standalone `Grounding_isDefinedBy` wikilink: inject as a default so
    // `createAsset` (or any service_call that consumes userInput.isDefinedBy)
    // can pin owner identity without burying the link inside the payload.
    // Authored as a real frontmatter wikilink, the identity asset's layout /
    // backlinks list every Grounding that references it. userInput from the
    // modal still wins over this default.
    if (grounding.isDefinedBy) {
      mergedInput = { isDefinedBy: grounding.isDefinedBy, ...(mergedInput ?? {}) };
    }
    if (grounding.serviceCallPayload) {
      // ems__Bug cb0e8c14 — parse the TEMPLATE first and substitute inside
      // its string values only. Substituting into the raw JSON text let a
      // `$input.<key>` value carrying `"` rewrite the payload structure:
      // `x","property":"ems__Bug_filedInTurn` turned
      // `{"property":"A","value":"$input.start"}` into a second `property`
      // key (JSON.parse keeps the last one), so the service wrote a property
      // the grounding never named. Keys are never substituted.
      let template: unknown;
      let templateParsed = true;
      try {
        template = JSON.parse(grounding.serviceCallPayload);
      } catch {
        templateParsed = false;
      }
      // A template that is not valid JSON on its own puts a token outside a
      // string position; the text path is kept for vault/clock tokens, but a
      // user-supplied value (`$input…` / `$value`) there would still rewrite
      // the structure — refuse loudly instead of injecting or silently
      // dropping the defaults (review of PR #4758).
      if (!templateParsed && /\$(?:input|value)\b/.test(grounding.serviceCallPayload)) {
        return {
          success: false,
          error:
            "service_call payload is not valid JSON before substitution and it " +
            "references $input/$value; a template with user tokens must parse as " +
            "JSON on its own, with each token inside a quoted string value",
        };
      }
      try {
        let defaults: unknown;
        if (templateParsed) {
          defaults = this.substitutePayloadStrings(template, (s) =>
            this.substituteVariables(s, targetIRI, userInput),
          );
        } else {
          defaults = JSON.parse(
            this.substituteVariables(
              grounding.serviceCallPayload,
              targetIRI,
              userInput,
            ),
          );
        }
        if (typeof defaults === "object" && defaults !== null) {
          // ems__Bug d849f92c — a key the payload hard-wires (`property` of
          // updateProperty, `folder` / `prototype` of createAsset) is the
          // command's ADDRESS, not an input: `--input '{"property":…}'` used to
          // win the spread below and re-point set-scheduled-date & co. at any
          // property, guarded ones included (ems__Effort_status), bypassing
          // set-property's refusal. An input key colliding with a payload key
          // is refused unless the grounding's own inputSchema declares it (the
          // author opted into overriding) or it carries the very same value.
          // Only the STEP's schema counts: a composite root declaring a key
          // does not license a step to have its fixed payload overridden (no
          // live composite does; on refusal the composite restores the click
          // target and removes files created by create_instance steps — a file
          // an earlier service_call step created is not removed). It is checked against the caller's
          // `userInput`, not `mergedInput`, which already carries the
          // grounding's own `isDefinedBy` default.
          // Fail CLOSED: the surrounding catch swallows any throw and drops
          // the payload defaults, which would hand the service the raw input —
          // exactly the bypass this guard exists for (review of #4761: a
          // BigInt value made JSON.stringify throw).
          let override: string | null;
          try {
            override = findPayloadKeyOverride(
              defaults as Record<string, unknown>,
              userInput,
              grounding.inputSchema,
            );
          } catch (e) {
            return {
              success: false,
              error: `service_call input could not be checked against the payload: ${
                e instanceof Error ? e.message : String(e)
              }`,
            };
          }
          if (override) {
            return {
              success: false,
              error:
                `service_call input key "${override}" overrides a value the ` +
                `command's payload fixes; it is not declared in the command's ` +
                `inputSchema — drop it from the input`,
            };
          }
          // Spread the already-merged `mergedInput` (which may carry the
          // standalone `Grounding_isDefinedBy` default from the block above),
          // so JSON-derived defaults stack on top without erasing it.
          mergedInput = { ...defaults, ...(mergedInput ?? {}) };
        }
      } catch {
        // Not valid JSON — ignore.
      }
    }

    // Issue #4046 — a service_call step that opted into
    // `exocmd__Grounding_targetsCreatedInstance` must make the SERVICE act on
    // the just-created asset, not on the composite click-target.
    //
    // `executeComposite` already re-points `stepPath` (→ `filePath` here) to
    // `lastCreatedPath` for such a step, but every registered service resolves
    // its file from the IRI it is handed — `IGroundingService.execute` has no
    // file-path channel — so the flag was silently ignored for `service_call`
    // and the step "succeeded" while operating on the click-target.
    //
    // Re-expressing `filePath` as an `obsidian://vault/<path>` IRI is the
    // dialect BOTH target resolvers already accept: the CLI's
    // `createPathBasedTargetResolver` strips it via `iriToVaultPath`, and the
    // plugin's `createObsidianTargetResolver` decodes it and looks the path up
    // in `app.vault`. A bare vault-relative path would NOT work: the plugin
    // resolver treats a non-`obsidian://` input as a uid/@id and falls into a
    // metadataCache scan that cannot match a file path.
    //
    // ⛤ Why the plugin lookup finds an asset a previous `create_instance` step
    // has only just written — measured in the shipped runtime (Obsidian 1.13.7
    // `app.js`), NOT assumed: `FileSystemAdapter.write` awaits
    // `reconcileInternalFile` in a `finally`, which reaches
    // `Vault.onChange("file-created")` → `fileMap[path] = new TFile(...)`. So the
    // `TFile` exists in the Vault index before `adapter.write` resolves — and
    // `Vault.create` itself adds no registration, it delegates to that very
    // `adapter.write` and then calls `getAbstractFileByPath`. Frontmatter is a
    // separate matter: `metadataCache` DOES lag, which is why
    // `createRepairFolderService` reads it fresh from disk (req 8efc003c).
    //
    // Scoped to the opt-in flag on purpose: with the flag absent this is
    // `targetIRI` byte-for-byte, so every existing grounding is unaffected.
    // With the flag set but NO prior create_instance, `executeComposite` leaves
    // `stepPath === filePath` (the click-target), so the step still targets the
    // click-target. `$target` substitution above deliberately keeps using the
    // source `targetIRI` (link-back semantics, see executeComposite).
    const serviceTargetIRI =
      grounding.targetsCreatedInstance === true && filePath
        ? vaultPathToIRI(filePath)
        : targetIRI;

    // req 8d27f21d (ticket 8421b014, sibling of 454ccedf) — the last-modified
    // invariant reaches the NINTH grounding type here. The service writes its
    // target through channels this executor never sees (IVaultAdapter.modify /
    // process / IFileSystemWriter.updateFile / vault.rename), so the stamp is
    // decided by the target's BYTES: snapshot before the call, re-read after
    // it returned, stamp only when they differ. See stampServiceCallTarget.
    const before = await this.readServiceCallSnapshot(filePath);
    await service.execute(serviceTargetIRI, mergedInput);
    await this.stampServiceCallTarget(filePath, before, mergedInput);
    return { success: true };
  }

  /**
   * req 8d27f21d — the service_call target BEFORE `service.execute`: its bytes
   * and, when the target is NOT yet UUID-canon-named, the path it would move
   * to under rename-to-uid (`<same folder>/<exo__Asset_uid>.md`). `undefined`
   * when there is nothing to compare against (no path, or the path does not
   * exist yet — a satellite-creating step with no target).
   *
   * The relocation candidate is decided HERE, before the call, on purpose:
   *   - the uid comes from the target's frontmatter, i.e. from user data, and
   *     becomes a write path — so it must be a well-formed UUID (review LOW-1);
   *     anything else yields no candidate at all;
   *   - a candidate that ALREADY exists before the call is not a rename target
   *     but a neighbour (a duplicate uid in the folder): after a move-only
   *     service the executor must not mistake it for the moved file and stamp a
   *     file the service never touched (review observation) — so it is
   *     dropped up front.
   */
  private async readServiceCallSnapshot(
    filePath: string,
  ): Promise<ServiceCallSnapshot | undefined> {
    if (!filePath) return undefined;
    if (!(await this.fileReader.fileExists(filePath))) return undefined;
    // Issue #4601 — past the empty gap: a snapshot read as "" would make an
    // untouched target look changed afterwards (a spurious last-modified
    // stamp) and would lose the rename-to-uid candidate below.
    const bytes = await this.readPastEmptyGap(filePath);
    const uidRaw = this.frontmatterService.parseObject(bytes)?.exo__Asset_uid;
    const uid =
      typeof uidRaw === "string" ? uidRaw.trim().replace(/^"|"$/g, "") : "";
    if (!UUID_CANON_RE.test(uid)) return { bytes };
    const slash = filePath.lastIndexOf("/");
    const folder = slash >= 0 ? filePath.slice(0, slash + 1) : "";
    const canon = `${folder}${uid}.md`;
    if (canon === filePath) return { bytes };
    if (await this.fileReader.fileExists(canon)) return { bytes };
    return { bytes, canon };
  }

  /**
   * req 8d27f21d (ticket 8421b014) — stamp `exo__Asset_updatedAt` on the
   * service_call target the service just changed.
   *
   * Runs strictly on the success path, AFTER `service.execute` returned: a
   * throwing service never reaches this point, so the target keeps whatever
   * the service left and the result is `{ success: false }` (execute's catch);
   * a failure while re-reading or writing the stamp surfaces the same way, with
   * its own message — never a silent half-stamp.
   *
   * Why bytes and not a writer hook (measured @ d0216a8a, 2026-09-17): the 17
   * service_call commands write through FOUR channels — `IVaultAdapter.modify`
   * (TaskStatusService, PropertyCleanupService, FixMissingLabelService,
   * ArchiveAssetService), `IVaultAdapter.process` + `rename`
   * (RenameToUidService), `IFileSystemWriter.updateFile` (the updateProperty /
   * removeProperty / setStatus factories) and the create channels of the
   * satellite services — and `packages/services` called
   * `IVaultAdapter.updateFrontmatter` zero times. There is no single
   * service-side write point; the single point is here.
   *
   * NON-stamps, same rules as `stampUpdatedAt` (req 454ccedf):
   *   - byte-identical target — a no-op service, a satellite-only service
   *     (create-note, duplicate-asset, create-related-*: the target is never
   *     written), a move-only service (repair-folder). Nothing is written.
   *   - the service was told to write `exo__Asset_updatedAt` itself
   *     (updateProperty / removeProperty with `property = exo__Asset_updatedAt`)
   *     — it owns the key; exactly one key line.
   *   - a target without a frontmatter block.
   *
   * Re-locate: rename-to-uid rewrites the target AND renames it to
   * `<same folder>/<exo__Asset_uid>.md` (UUID-canon — the same shape
   * `executeCreateInstance` builds for a new instance). When the snapshot path
   * is gone, the executor looks for the file at the candidate the snapshot
   * pre-computed BEFORE the call (well-formed UUID only, and only if nothing
   * lived there yet — see readServiceCallSnapshot). A move to ANOTHER folder
   * (repair-folder) does not resolve and is left alone — its content did not
   * change anyway.
   *
   * Not governed (req 8d27f21d §Not governed): files the service changed
   * BESIDES its target (rename-to-uid's `updateLinks` in other assets) and the
   * satellite files themselves (their `updatedAt` is the create side).
   */
  private async stampServiceCallTarget(
    filePath: string,
    snapshot: ServiceCallSnapshot | undefined,
    mergedInput?: UserInput,
  ): Promise<void> {
    if (snapshot === undefined) return;
    const path = await this.locateServiceCallTarget(filePath, snapshot);
    if (path === undefined) return;
    const before = snapshot.bytes;
    // A plain read on purpose (issue #4601): an `after` read as "" ends in no
    // write at all — `stampUpdatedAt` returns frontmatter-less content
    // unchanged, and the `stamped === after` check below then returns.
    const after = await this.fileReader.readFile(path);
    if (after === before) return;
    const ownProperty =
      typeof mergedInput?.property === "string"
        ? mergedInput.property
        : undefined;
    const stamped = this.stampUpdatedAt(before, after, ownProperty);
    if (stamped === after) return;
    await this.fileWriter.updateFile(path, stamped);
  }

  /**
   * req 8d27f21d — where the service_call target lives AFTER the service ran:
   * the snapshot path when it still exists, else the UUID-canon candidate the
   * snapshot pre-computed (rename-to-uid moved it there — the candidate did
   * not exist before the call, see readServiceCallSnapshot), else nowhere
   * (a move to another folder: content unchanged, nothing to stamp).
   */
  private async locateServiceCallTarget(
    filePath: string,
    snapshot: ServiceCallSnapshot,
  ): Promise<string | undefined> {
    if (await this.fileReader.fileExists(filePath)) return filePath;
    if (
      snapshot.canon !== undefined &&
      (await this.fileReader.fileExists(snapshot.canon))
    ) {
      return snapshot.canon;
    }
    return undefined;
  }

  private async executeConvertToTask(filePath: string): Promise<ExecutionResult> {
    const content = await this.readTargetForMutation(filePath);
    // Issue #3222: route the hardcoded class label through the same
    // execution-time resolver as create_instance (#3220) so the written
    // exo__Instance_class is UUID-canon when a resolver is wired; falls back
    // to label-form for tests/CLI/headless. See resolveClassRefToUid.
    const classRef = await this.resolveClassRefToUid("ems__Task");
    const updated = this.stampUpdatedAt(
      content,
      this.frontmatterService.updateProperty(
        content,
        "exo__Instance_class",
        `["[[${classRef}]]"]`,
      ),
      "exo__Instance_class",
    );
    await this.fileWriter.updateFile(filePath, updated);
    return { success: true };
  }

  private async executeConvertToProject(filePath: string): Promise<ExecutionResult> {
    const content = await this.readTargetForMutation(filePath);
    // Issue #3222: see executeConvertToTask — same UID-canon resolution.
    const classRef = await this.resolveClassRefToUid("ems__Project");
    const updated = this.stampUpdatedAt(
      content,
      this.frontmatterService.updateProperty(
        content,
        "exo__Instance_class",
        `["[[${classRef}]]"]`,
      ),
      "exo__Instance_class",
    );
    await this.fileWriter.updateFile(filePath, updated);
    return { success: true };
  }

  /**
   * Subproject 17f58ebe Веха 3 — `body_template` grounding. Resolve a body
   * template (inline `bodyTemplate` literal OR `templateRef` →
   * `exotemplate__Template` body via the injected loader) and write it as the
   * BODY of the target file, preserving its frontmatter. `$token` markers are
   * resolved via the shared SubstitutionResolverRegistry (Веха 4). Inside a
   * `composite`, the target is the most-recently created asset (the composite
   * threads its path here) — so create_instance + body_template gives a created
   * asset with a templated body.
   */
  private async executeBodyTemplate(
    grounding: GroundingDefinition,
    targetIRI: string,
    targetFilePath: string,
    userInput?: UserInput,
  ): Promise<ExecutionResult> {
    // 1. Source the raw template markdown. templateRef (homoiconic, points at an
    //    exotemplate__Template asset) wins; inline bodyTemplate is the fallback
    //    / test path. Neither → fail loud (a no-op body write is a config error).
    let rawBody: string | null = null;
    if (grounding.templateRef) {
      if (!this.templateLoader) {
        // A templateRef was authored but no loader is wired — degrade to the
        // inline literal if present, else fail loud rather than silently no-op.
        if (grounding.bodyTemplate === undefined) {
          return {
            success: false,
            error: `body_template: templateRef "${grounding.templateRef}" set but no TemplateLoaderPort is wired (and no inline bodyTemplate fallback).`,
          };
        }
        rawBody = grounding.bodyTemplate;
      } else {
        rawBody = await this.templateLoader(grounding.templateRef);
        if (rawBody === null) {
          return {
            success: false,
            error: `body_template: templateRef "${grounding.templateRef}" did not resolve to a template body (asset missing or empty).`,
          };
        }
      }
    } else if (grounding.bodyTemplate !== undefined) {
      rawBody = grounding.bodyTemplate;
    } else {
      return {
        success: false,
        error: "body_template requires bodyTemplate or templateRef",
      };
    }

    // 2. Resolve $token markers via the shared registry (Веха 4). Context is
    //    lenient — unknown / empty / non-scalar tokens stay literal.
    const resolved = resolveTemplateBody(rawBody, {
      userInput,
      targetIRI,
      targetFilePath,
    });

    // 3. Write the resolved markdown as the target file's body, preserving any
    //    frontmatter the create_instance step (or the existing file) wrote.
    let content: string;
    try {
      content = await this.readTargetForMutation(targetFilePath);
    } catch (error) {
      return {
        success: false,
        error: `body_template: failed to read target file "${targetFilePath}": ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    // req 454ccedf — the stamp keys on the frontmatter of the CONTENT ABOUT TO
    // BE WRITTEN, not of the original: a plain-markdown target stays plain
    // (no invented block), while a template that itself opens with `---`
    // turns the file INTO a frontmatter-bearing asset and is stamped like one
    // — after this write the file HAS a frontmatter block, so the stamp lands
    // where every later mutation will look for it (review nit-1, named
    // rather than special-cased).
    const newContent = this.stampUpdatedAt(
      content,
      GroundingExecutor.replaceBody(content, resolved),
    );
    await this.fileWriter.updateFile(targetFilePath, newContent);
    return { success: true };
  }

  /**
   * The leading line ending a body read must swallow — CRLF, a bare `\r` and a
   * bare `\n`, the SAME three forms `matchFrontmatterBlock` accepts at a fence.
   *
   * ⛔ Its predecessor was `/^\r?\n/`, which CANNOT strip a lone `\r`: `\r?\n`
   * is indivisible and needs at least one `\n`. On a lone-CR asset that left
   * the separator glued to the extracted body.
   */
  private static readonly LEADING_EOL = /^(?:\r\n|\r|\n)/;

  /**
   * Replace a markdown file's body (everything after the leading frontmatter
   * block) with `body`, keeping the block EXACTLY as it stands on disk: both
   * fences' own line endings, the YAML verbatim, the BOM where the user put it.
   * When the content opens with no frontmatter block the whole content becomes
   * `body` — unchanged, the executor invents no block (req 454ccedf, axis B8).
   *
   * ⛔ WITHDRAWN (#4473): this used to carry its OWN
   * `/^---\r?\n[\s\S]*?\r?\n---/` and, on no match, return `body` VERBATIM.
   * `\r?\n` is indivisible so it needs at least one `\n`, and `^---` cannot
   * reach past a `U+FEFF` byte — so on a lone-CR-fenced or a BOM-prefixed asset
   * the match was `null` and THE WHOLE FILE became the templated body:
   * `exo__Asset_uid`, `exo__Instance_class` and every other pre-existing
   * property were discarded. Nothing downstream could flag it, because
   * `stampUpdatedAt` returns early for exactly that shape (`if
   * (!parse(updated).exists) return updated`), so the identity-less content
   * reached disk without even an `updatedAt` stamp to show something changed.
   * The block's bytes have ONE owner now — `FrontmatterService.leadingBlock`
   * (#4469) — so this path cannot disagree with `set-body` or the adapter.
   *
   * ⛤ AND THE SEAM GETS THE FILE'S OWN EOL, never a bare LF. The old
   * `` `${fmMatch[0]}\n${body}` `` spliced an LF into a CRLF block on every
   * CRLF asset it DID match — one write, two line-ending styles in one file.
   * The rule is req `2d072437-c19d-49a4-ae89-f20b6185571f` decision 2, stated
   * there for the sibling `FrontmatterService.updateProperty` write path: a
   * newly inserted line gets the FILE's own EOL, taken from the opening fence.
   *
   * ⛤ BOM policy: a RUN of leading U+FEFF collapses to EXACTLY ONE — the same
   * decision `FrontmatterService.spliceBlock` and
   * `FileSystemVaultAdapter.replaceFrontmatter` take, because a user whose file
   * went through two channels must not get two different answers.
   *
   * NOTE: an EMPTY frontmatter (`---\n---`) has no separator to give between
   * the fences, so it still reads as "no block" and `body` replaces the whole
   * file — unchanged by this conversion (the shared predicate CONSUMES the
   * opening terminator before searching for the closing fence, so one physical
   * separator can never serve as both). This never triggers on the composite
   * create_instance path (it always writes non-empty frontmatter:
   * uid/label/instance_class/createdAt); it only affects a standalone
   * body_template on an empty-FM file — an acceptable corner.
   */
  private static replaceBody(content: string, body: string): string {
    const leading = FrontmatterService.leadingBlock(content);
    if (!leading) return body;
    return `${leading.text}${leading.eol}${body}`;
  }

  /**
   * req 915b20b2 — extract a markdown file's BODY (everything after the leading
   * frontmatter block), the inverse of {@link replaceBody}. Strips the single
   * line ending {@link replaceBody} inserts between the closing fence and the
   * body, so `extractBody(replaceBody(fm, body)) === body` in ALL THREE
   * encodings. When the content opens with no frontmatter block, the whole
   * content IS the body. Used by `create_instance` `cloneTargetBody` to carry
   * the $target body forward.
   *
   * ⛔ WITHDRAWN (#4473): this used to carry the same local
   * `/^---\r?\n[\s\S]*?\r?\n---/` as `replaceBody`, with the mirror-image
   * consequence — on a lone-CR-fenced or BOM-prefixed $target the match was
   * `null` and the WHOLE FILE came back as "the body", so `cloneTargetBody`
   * copied the source asset's FRONTMATTER into the new asset's body (the one
   * thing that path documents it never does).
   *
   * ⛔ The slice is by `leadingBlock().end` — the offset in the ORIGINAL string
   * — NOT by the length of the returned `text`: the two differ by exactly the
   * BOM bytes the accessor normalises away, and slicing by a reconstruction's
   * length prints part of the closing fence as body (measured on `get-body`
   * before #4469: a CRLF asset yielded `"--\r\nTHE REAL BODY"`).
   *
   * NOTE (symmetric to {@link replaceBody}): an EMPTY frontmatter (`---\n---`)
   * has no separator between the fences, so it reads as "no block" and the whole
   * content is returned as the body. This never affects the cloneTargetBody path
   * in practice: a real $target always carries non-empty frontmatter
   * (uid/label/instance_class), so its block is matched and only the true body
   * is extracted.
   */
  private static extractBody(content: string): string {
    const leading = FrontmatterService.leadingBlock(content);
    if (!leading) return content;
    return content
      .slice(leading.end)
      .replace(GroundingExecutor.LEADING_EOL, "");
  }

  private async executeCreateInstance(
    grounding: GroundingDefinition,
    targetIRI: string,
    targetFilePath: string,
    userInput?: UserInput,
    /** req c0122d7f — see {@link execute}'s `createdInstancePath`. */
    createdInstancePath?: string,
  ): Promise<ExecutionResult> {
    if (!grounding.targetFolder) {
      return { success: false, error: "create_instance requires targetFolder" };
    }

    const properties: Record<string, unknown> = {};

    // RFC 727572d2 — Read $target frontmatter ONCE for both InheritanceRule
    // step AND $target.property resolver. Previously gated by
    // `grounding.inheritanceRule.length > 0` (RFC 32445c1c); now also needed
    // by Universal Default Template's `$target.property(isDefinedBy)` etc.
    let targetFm: Record<string, string | string[]> | null = null;
    // req 915b20b2 — target BODY clone: captured from the same single read as
    // targetFm when `cloneTargetBody` is set (empty string if the target has no
    // body). `null` = not requested / not read.
    let targetBody: string | null = null;
    const needsTargetRead =
      (grounding.inheritanceRule && grounding.inheritanceRule.length > 0) ||
      (grounding.propertyDefault &&
        grounding.propertyDefault.some(
          (pd) =>
            typeof pd.value === "string" && pd.value.includes("__SUBSTITUTE"),
        )) ||
      // RFC ce27e55d: labelTemplate с токеном `$target.<prop>` нуждается
      // в frontmatter target'а для substituteVariables. Чисто `$nowCompact`
      // или `$today` не требуют target read, поэтому проверяем dotted-form.
      (grounding.labelTemplate !== undefined &&
        /\$target\./.test(grounding.labelTemplate)) ||
      // req 915b20b2 — target body clone needs the target file content too.
      grounding.cloneTargetBody === true;
    if (needsTargetRead && targetIRI && targetFilePath) {
      let targetContent: string;
      try {
        // Issue #4601 — past the empty gap: on "" the target's frontmatter
        // parses as absent, so what the new asset takes from the target (its
        // inheritance rules, `$target.<prop>` values, the cloned body) comes
        // out empty, and the asset is created all the same.
        targetContent = await this.readPastEmptyGap(targetFilePath);
      } catch (error) {
        return {
          success: false,
          error: `create_instance: failed to read $target file "${targetFilePath}": ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      targetFm = this.frontmatterService.parseObject(targetContent) ?? null;
      if (grounding.cloneTargetBody) {
        targetBody = GroundingExecutor.extractBody(targetContent);
      }
    }

    // RFC 727572d2 — Resolve grounding's targetClass to canonical UID once
    // for the $grounding.targetClass resolver below.
    let groundingTargetClassUid: string | undefined;
    if (grounding.targetClass) {
      groundingTargetClassUid = await this.resolveClassRefToUid(
        grounding.targetClass,
      );
    }

    // RFC 727572d2 — Step 1 (PropertyDefault, parser-merged Universal +
    // Grounding). The parser (CommandResolver.resolvePropertyDefaults) has
    // already prepended UniversalDefaultTemplate entries and applied Grounding
    // overrides by propertyName. Executor just resolves any remaining markers
    // and writes results.
    //
    // Safety net (RFC 727572d2 Q3): when no PropertyDefault entries arrived
    // AT ALL (no Universal singleton in vault + no Grounding entries), fall
    // back to the legacy hardcoded primitives with a loud warn — protects
    // cold-start race on mobile boot paths from creating empty/invalid assets.
    // req c03f9e3e — per-ontology efforts routing. The resolver chain is
    // synchronous, so the SECOND hop (dereference an asset the click-target
    // points at and read a property off it) is pre-resolved here, up front,
    // into targetRefFm before applyPropertyDefaultStep. No-op (undefined) when
    // no `targetRefProperty` marker is present or no `refToFrontmatter` is wired.
    const targetRefFm = await this.preResolveTargetRefs(
      grounding.propertyDefault,
      targetFm,
    );
    // req 67f4d6b7 — `namedQuery(<uid>)` values, run up front (async) so the
    // resolver chain stays synchronous. A named query that returns nothing
    // stops the creation here, BEFORE anything is written.
    const namedQueries = await this.preResolveNamedQueries(
      grounding.propertyDefault,
      targetIRI,
      userInput,
    );
    if (!namedQueries.success) {
      return { success: false, error: namedQueries.error };
    }
    const ctx: ResolverContext = {
      userInput,
      targetIRI,
      targetFilePath,
      targetFm: targetFm ?? undefined,
      targetRefFm,
      namedQueryValues: namedQueries.values,
      groundingTargetClassUid,
      createdInstancePath,
    };
    if (grounding.propertyDefault && grounding.propertyDefault.length > 0) {
      this.applyPropertyDefaultStep(properties, grounding.propertyDefault, ctx);
    }

    // RFC 727572d2 Q3 safety net (defense-in-depth). After applying PropertyDefaults
    // — whether from Universal Template, Grounding, or both — check that the essential
    // primitives are present. Fill any gaps from legacy TS primitives (selective top-up,
    // not all-or-nothing). Triggers when:
    //   - Universal singleton is fully absent (no PDs reach executor at all)
    //   - Universal singleton present but does NOT cover one of the 4 essentials
    //     (e.g. partial vault corruption, in-flight migration)
    //   - Grounding-specific PD set overrides Universal entries but leaves gaps
    //
    // Each fired gap-fill is logged so vault health regressions are visible.
    // Phase A top-up: fill missing scalar primitives (uid/createdAt/label/
    // Instance_class). Backlink is deferred to Phase B (after IR step) so
    // we don't write legacy default before IRs get a chance.
    this.applyMissingScalarPrimitives(
      properties,
      userInput,
      groundingTargetClassUid,
      grounding,
      targetIRI,
      targetFm,
      targetFilePath,
    );

    // userInput wins over PropertyDefault and InheritanceRule — apply after
    // PropertyDefault so explicit user values override Universal defaults.
    if (userInput) {
      for (const [key, value] of Object.entries(userInput)) {
        if (key === "label") continue;
        // Issue #3744 — `body` is a reserved engine input (symmetric to
        // `label`): it never becomes a frontmatter key; instead it is written
        // as the created asset's markdown body below.
        if (key === "body") continue;
        // Feature ec15f83e / req 57b03ab3 — `plannedDate` is a reserved engine
        // input (the plugin modal's date field / the CLI `--date` parameter):
        // it never becomes a frontmatter key; it selects the instance's target
        // DATE for `$today`/label resolution + the prototype-time planned-
        // timestamp stamp (see applyPrototypeTimePropagation). Defaults to today.
        if (key === "plannedDate") continue;
        if (value === null || value === undefined) continue;
        properties[key] = value;
      }
    }

    // RFC 727572d2 — Step 2 (InheritanceRule, parser-merged Universal +
    // Grounding). Universal IRs include the per-prototype backlink rules
    // (TaskPrototype → exo__Asset_prototype, etc.) AND the Bug #5 fix
    // (Project → ems__Effort_parent — NOT exo__Asset_prototype).
    if (
      grounding.inheritanceRule &&
      grounding.inheritanceRule.length > 0 &&
      targetFm
    ) {
      await this.applyInheritanceRuleStep(
        properties,
        grounding.inheritanceRule,
        targetFm,
      );
    }

    // Phase B top-up: backlink. Only fires when NO backlink-shaped key was
    // written by PD step / IR step AND grounding has no explicit
    // linkBackProperty. Safety-net for degraded mode where Universal singleton
    // is fully absent (IRs missing → no rule wrote backlink). Bug #5 returns
    // here, but a corrupt asset is preferable to creation failure.
    await this.applyMissingBacklinkTopUp(
      properties,
      grounding,
      targetIRI,
      targetFilePath,
      targetFm,
    );

    // Per-Grounding explicit linkBackProperty (legacy escape hatch) — still
    // honoured when set. Universal IRs handle the default case; per-Grounding
    // explicit overrides win.
    if (targetIRI && grounding.linkBackProperty) {
      if (properties[grounding.linkBackProperty] === undefined) {
        const backLinkTarget = GroundingExecutor.extractBacklinkTarget(
          targetIRI,
          targetFilePath,
        );
        properties[grounding.linkBackProperty] = `"[[${backLinkTarget}]]"`;
      }
    }

    // Feature ec15f83e / req 57b03ab3 — when the $target prototype declares a
    // time-of-day on itself (ems__EffortPrototype_startTime/_endTime), stamp
    // the instance's planned timestamps for the chosen date (default today).
    // No-op for prototypes / create flows without a time-of-day.
    this.applyPrototypeTimePropagation(properties, targetFm, userInput);

    // Determine uid for filename — read from properties (PropertyDefault wrote
    // it via $randomUUIDv4 token; top-up guaranteed it's set otherwise).
    const uid = properties.exo__Asset_uid as string;

    // Ticket 534a7a46 — the declared range types each scalar, so a button press
    // lands the same YAML form `cli create` writes. The keys are read HERE, on
    // the statement before the write, and nothing mutates `properties` after
    // this point: a snapshot taken any earlier would miss the keys the steps
    // above inject (`$randomUUIDv4` uid top-up, `linkBackProperty`,
    // `applyPrototypeTimePropagation`) — the class of defect
    // `self-satisfying-metric-weak-verifier` §A49 records.
    const declaredRanges = this.declaredRanges
      ? await this.declaredRanges(Object.keys(properties))
      : undefined;
    const content = this.frontmatterService.createFrontmatter(
      "",
      properties,
      declaredRanges === undefined
        ? undefined
        : (suppliedKey) => declaredRanges.get(suppliedKey),
    );
    // Issue #3136 (Q3.b closure): allow `$targetFolder` / `$target` tokens in
    // `grounding.targetFolder` so new instances can inherit the target's
    // parent folder declaratively (replacing legacy `createTaskForDailyNote`).
    //
    // T1 "Create Instance" (project bbe40f8c): `$isDefinedByFolder` resolves
    // to the folder of the instance's chosen `exo__Asset_isDefinedBy` ontology
    // (co-location invariant). The host page is the class definition (which may
    // live in a different ontology than the one the user picks), so we cannot
    // reuse `$targetFolder` here. Falls back to the host folder when the ref
    // cannot be resolved — a degraded location beats a failed create.
    const resolvedFolder = grounding.targetFolder.includes("$isDefinedByFolder")
      ? await this.resolveIsDefinedByFolder(properties, targetFilePath)
      : this.substituteVariables(
          grounding.targetFolder,
          targetIRI,
          userInput,
          undefined,
          targetFilePath,
        );
    const filePath = resolvedFolder ? `${resolvedFolder}/${uid}.md` : `${uid}.md`;

    // Issue #3744 — `body` is a reserved userInput key (symmetric to `label`):
    // when present and a non-empty string it becomes the new asset's markdown
    // body, written in the same create (one `apply`, no composite grounding,
    // no literal token). Reuses `replaceBody` — the same helper `body_template`
    // uses — to splice the body after the just-built frontmatter. Absent/empty
    // → frontmatter-only content (current behavior; the plugin inline button
    // simply never passes `body`, so zero regression).
    //
    // req 915b20b2 — `cloneTargetBody`: when the grounding asks to clone the
    // click-target's body AND no explicit non-empty `userInput.body` was passed,
    // splice the captured `targetBody` (empty target body → frontmatter-only, no
    // spurious content). Precedence: explicit userInput.body > cloned target
    // body > empty. Frontmatter is never copied — only the markdown body.
    const rawBody = userInput?.body;
    const bodyToWrite =
      typeof rawBody === "string" && rawBody.length > 0
        ? rawBody
        : grounding.cloneTargetBody &&
            typeof targetBody === "string" &&
            targetBody.length > 0
          ? targetBody
          : null;
    const finalContent =
      bodyToWrite !== null
        ? GroundingExecutor.replaceBody(content, bodyToWrite)
        : content;

    await this.fileWriter.createFile(filePath, finalContent);

    // Issue #3184 B5: surface the created file's vault-relative path so the
    // presentation layer can open it in a new tab. Core stays surface-agnostic
    // — actually opening the file is wired by the platform adapter through
    // CommandExecutionFlow's optional IFileOpener dependency.
    return { success: true, openPath: filePath };
  }

  /**
   * Feature ec15f83e / req 57b03ab3 — the target DATE for a newly-created
   * instance: the reserved `plannedDate` userInput (the plugin modal's date
   * field / the CLI `--date` parameter) when a valid `YYYY-MM-DD`; otherwise
   * today's LOCAL calendar day (req 26d79c70 / #3809 — same source and basis as
   * the `$today` SubstitutionToken and `$date`, which use local `Date` getters).
   * Drives BOTH the date-denoting label (`$today` in the labelTemplate) AND the
   * planned timestamps, so the two never disagree — and, since the prototype
   * time-of-day at {@link applyPrototypeTimePropagation} is already a local
   * `"YYYY-MM-DDTHH:MM:SS"`, the DATE and TIME are now both local (the former
   * UTC date slice made them disagree just after local midnight in a UTC+N
   * timezone). `nowDate` lets callers reuse an already-computed `clock.now()`
   * Date (substituteVariables) to avoid a second clock read; both code paths
   * resolve `plannedDate` identically.
   */
  private resolveInstanceDate(userInput?: UserInput, nowDate?: Date): string {
    const explicit = GroundingExecutor.firstScalar(
      userInput?.["plannedDate"] as string | string[] | undefined,
    );
    if (explicit && /^\d{4}-\d{2}-\d{2}$/.test(explicit)) return explicit;
    return DateFormatter.toDateString(nowDate ?? this.clock.now());
  }

  /**
   * Feature ec15f83e / req 57b03ab3 — when the $target prototype declares a
   * time-of-day on itself (`ems__EffortPrototype_startTime`, optionally
   * `_endTime`, in `"HH:MM"` form), stamp the new instance's
   * `ems__Effort_plannedStartTimestamp` (and `_plannedEndTimestamp`) =
   * {@link resolveInstanceDate} + that time, as a FULL timezone-naive local
   * dateTime `"YYYY-MM-DDTHH:MM:SS"` (Asia/Almaty convention — matches the
   * existing `ems__Effort_plannedStartTimestamp` frontmatter shape).
   *
   * No-op only when the prototype declares NO time-of-day at all (neither
   * `startTime` nor `endTime`) → zero regression for create flows without a
   * time. A prototype with only `_endTime` (e.g. an `ems__ActionPrototype`
   * point-in-time intake) stamps just `_plannedEndTimestamp` (#3929). Never
   * overwrites a planned timestamp that an explicit `userInput` already wrote
   * into `properties` (the prototype time is a default, not an override).
   *
   * Reads from `targetFm`, which is only populated when `needsTargetRead` is
   * true (InheritanceRule / `__SUBSTITUTE` PropertyDefault / `$target.`
   * labelTemplate). For the real prototype-instance flow this always holds —
   * the `exo__Asset_prototype` backlink InheritanceRule forces the read — so a
   * time-bearing prototype is always seen; a null `targetFm` is a safe no-op.
   */
  private applyPrototypeTimePropagation(
    properties: Record<string, unknown>,
    targetFm: Record<string, string | string[]> | null,
    userInput?: UserInput,
  ): void {
    if (!targetFm) return;
    const startTime = GroundingExecutor.firstScalar(
      targetFm["ems__EffortPrototype_startTime"],
    );
    const endTime = GroundingExecutor.firstScalar(
      targetFm["ems__EffortPrototype_endTime"],
    );
    // No-op only when the prototype declares NO time-of-day at all. A prototype
    // with only `_endTime` and no `_startTime` (e.g. an ems__ActionPrototype —
    // a point-in-time БАД/med intake at its `_endTime`) must still stamp its
    // planned end timestamp; the earlier `if (!startTime) return` dropped it
    // entirely (#3929).
    if (!startTime && !endTime) return;
    const instanceDate = this.resolveInstanceDate(userInput);
    if (
      startTime &&
      properties["ems__Effort_plannedStartTimestamp"] === undefined
    ) {
      const startTs = GroundingExecutor.combineDateAndTime(
        instanceDate,
        startTime,
      );
      if (startTs !== null) {
        properties["ems__Effort_plannedStartTimestamp"] = startTs;
      } else {
        LoggingService.warn(
          `[GroundingExecutor] prototype ems__EffortPrototype_startTime "${startTime}" is not a valid HH:MM[:SS] time-of-day — skipping plannedStartTimestamp stamp.`,
        );
      }
    }
    if (endTime && properties["ems__Effort_plannedEndTimestamp"] === undefined) {
      const endTs = GroundingExecutor.combineDateAndTime(instanceDate, endTime);
      if (endTs !== null) {
        properties["ems__Effort_plannedEndTimestamp"] = endTs;
      } else {
        LoggingService.warn(
          `[GroundingExecutor] prototype ems__EffortPrototype_endTime "${endTime}" is not a valid HH:MM[:SS] time-of-day — skipping plannedEndTimestamp stamp.`,
        );
      }
    }
  }

  /**
   * First scalar of a frontmatter value (`string | string[]`), trimmed with any
   * surrounding YAML quotes stripped. Returns null for empty / non-string.
   */
  private static firstScalar(
    value: string | string[] | undefined,
  ): string | null {
    if (value === undefined || value === null) return null;
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw !== "string") return null;
    const trimmed = raw
      .trim()
      .replace(/^["'](.*)["']$/, "$1")
      .trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * Combine a `YYYY-MM-DD` date with a `"HH:MM"` (or `"HH:MM:SS"`) time-of-day
   * into a full timezone-naive local dateTime `"YYYY-MM-DDTHH:MM:SS"`. A bare
   * `HH:MM` gets `:00` seconds appended; an already-`HH:MM:SS` value passes
   * through. NEVER emits a trailing timezone offset.
   *
   * Returns null when `timeOfDay` is not a valid `HH:MM[:SS]` (HH 00-23, MM/SS
   * 00-59) — the caller then skips stamping rather than splicing a garbage
   * value into the typed `ems__Effort_planned*Timestamp` (which downstream
   * calendar/sort consumers could not parse). Defensive against a malformed
   * user-authored `ems__EffortPrototype_startTime`.
   */
  private static combineDateAndTime(
    date: string,
    timeOfDay: string,
  ): string | null {
    if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(timeOfDay)) return null;
    const time = /^\d{2}:\d{2}$/.test(timeOfDay) ? `${timeOfDay}:00` : timeOfDay;
    return `${date}T${time}`;
  }

  /**
   * T1 "Create Instance" (project bbe40f8c) — resolve the co-located folder for
   * a new instance from its just-written `exo__Asset_isDefinedBy` value, using
   * the injected {@link RefToFolderResolver}. The instance lives in the folder
   * of the file its `isDefinedBy` ontology points at (co-location invariant).
   *
   * Falls back to the host (target) file's parent folder when:
   *   - no `exo__Asset_isDefinedBy` was written (no ontology chosen),
   *   - no resolver is wired (CLI/test harness without a vault index),
   *   - the resolver returns null/throws (ontology file not found).
   * A degraded-but-valid location is preferable to a failed create; the
   * co-location audit (`audit co-location`) surfaces any drift.
   */
  private async resolveIsDefinedByFolder(
    properties: Record<string, unknown>,
    targetFilePath: string,
  ): Promise<string> {
    const hostFolder = GroundingExecutor.parentFolderOf(targetFilePath);
    const rawIsDefinedBy = properties["exo__Asset_isDefinedBy"];
    const ref = GroundingExecutor.extractBareRef(rawIsDefinedBy);
    if (ref && this.refToFolder) {
      try {
        const folder = await this.refToFolder(ref);
        if (folder !== null && folder !== undefined) return folder;
      } catch (error) {
        LoggingService.error(
          `[GroundingExecutor] $isDefinedByFolder resolution failed for ref "${ref}" — falling back to host folder.`,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
    return hostFolder;
  }

  /** Vault-relative parent folder of a file path (empty when at vault root). */
  private static parentFolderOf(filePath: string): string {
    const normalized = filePath.replace(/^\/+/, "");
    const slashIdx = normalized.lastIndexOf("/");
    return slashIdx >= 0 ? normalized.slice(0, slashIdx) : "";
  }

  /**
   * Strip YAML quotes, wikilink brackets, and any `|alias` segment from a
   * frontmatter ref value (`'"[[<uid>|Label]]"'` → `<uid>`). Returns null when
   * the value is not a string or yields no bare ref.
   */
  private static extractBareRef(value: unknown): string | null {
    if (typeof value !== "string") return null;
    let ref = value.trim();
    ref = ref.replace(/^["']|["']$/g, "").trim();
    ref = ref.replace(/^\[\[/, "").replace(/\]\]$/, "");
    const pipeIdx = ref.indexOf("|");
    if (pipeIdx >= 0) ref = ref.slice(0, pipeIdx);
    ref = ref.trim();
    return ref.length > 0 ? ref : null;
  }

  /**
   * req c03f9e3e — per-ontology efforts routing. Pre-resolve the SECOND hop for
   * every `targetRefProperty(<refKey>|<propKey>)` marker in the grounding's
   * PropertyDefaults. The resolver chain runs synchronously (see
   * {@link resolveSubstitutionMarker}), so a dereference of another asset — which
   * needs an async vault lookup — cannot happen inside a resolver. Instead this
   * runs up front: for each distinct `refKey` referenced by a `targetRefProperty`
   * marker, read the bare ref out of the click-target's own frontmatter
   * (`targetFm[refKey]`), resolve THAT asset's frontmatter via the injected
   * {@link RefToFrontmatterResolver}, and return a map `refKey → frontmatter`
   * placed into {@link ResolverContext.targetRefFm}.
   *
   * Returns `undefined` (no async work, no context field) when there are no such
   * markers, no `refToFrontmatter` resolver is wired, or no target frontmatter was
   * read — the two-hop resolver then yields nothing and the create is not routed
   * (opt-in / zero regression for unconfigured groundings). A resolution failure
   * for one refKey is logged and stored as `null` rather than failing the create.
   */
  private async preResolveTargetRefs(
    propertyDefault: ReadonlyArray<PropertyDefaultResolved> | undefined,
    targetFm: Record<string, string | string[]> | null,
  ): Promise<Record<string, Record<string, unknown> | null> | undefined> {
    if (!propertyDefault || !this.refToFrontmatter || !targetFm) return undefined;
    const refKeys = new Set<string>();
    for (const { value } of propertyDefault) {
      if (typeof value !== "string") continue;
      const refKey = GroundingExecutor.extractTargetRefPropertyRefKey(value);
      if (refKey) refKeys.add(refKey);
    }
    if (refKeys.size === 0) return undefined;

    const map: Record<string, Record<string, unknown> | null> = {};
    for (const refKey of refKeys) {
      // First hop reads the click-target's own ref. isDefinedBy is single-valued
      // per the co-location invariant, but tolerate a single-item YAML-list form
      // (["[[O]]"]) — mirror the second-hop resolver's array unwrap for symmetry.
      const raw = targetFm[refKey];
      const refVal = Array.isArray(raw) ? raw[0] : raw;
      const ref = GroundingExecutor.extractBareRef(refVal);
      if (!ref) {
        map[refKey] = null;
        continue;
      }
      try {
        map[refKey] = await this.refToFrontmatter(ref);
      } catch (error) {
        LoggingService.error(
          `[GroundingExecutor] targetRefProperty second-hop resolution failed for ref "${ref}" (refKey "${refKey}") — routing skipped, instance co-locates with the click-target.`,
          error instanceof Error ? error : new Error(String(error)),
        );
        map[refKey] = null;
      }
    }
    return map;
  }

  /**
   * req 67f4d6b7 — run every `query__NamedQuery` named by a `namedQuery(<uid>)`
   * PropertyDefault marker with `$currentAsset` = the click-target and return the
   * scalar results keyed by query UID (a literal as its lexical form, an asset as
   * its wikilink `"[[<name>]]"`). No such marker → no work, no context field.
   * A query that fails or returns nothing (or an empty string) is a refusal: a
   * creation whose value is computed by the graph must not proceed with that
   * value missing. So is a `namedQuery` token without a query UID (used bare,
   * or through a TokenInvocation with an empty parameter) — it can never yield
   * a value. A PropertyDefault whose property the user supplied in `userInput`
   * is skipped: the user value wins anyway, its query is not needed.
   */
  private async preResolveNamedQueries(
    propertyDefault: ReadonlyArray<PropertyDefaultResolved> | undefined,
    targetIRI: string,
    userInput?: UserInput,
  ): Promise<{ success: boolean; values?: Record<string, string>; error?: string }> {
    if (!propertyDefault) return { success: true };
    const uids = new Set<string>();
    for (const { propertyName, value } of propertyDefault) {
      if (typeof value !== "string") continue;
      const plain = value.match(SUBSTITUTION_MARKER_RE);
      if (plain && plain[1] === "namedQuery") {
        return {
          success: false,
          error: `create_instance namedQuery value: PropertyDefault '${propertyName}' uses the namedQuery token without a query UID — reference it through a TokenInvocation whose parameter is the query__NamedQuery UID. Nothing was created.`,
        };
      }
      const m = value.match(PARAMETERISED_MARKER_RE);
      if (!m || m[1] !== "namedQuery") continue;
      // Same predicate as the userInput write loop below (`null`/`undefined` are
      // not written): only a value that WILL be written makes the query moot.
      if (userInput !== undefined && userInput[propertyName] != null) continue;
      const uid = GroundingExecutor.decodeBase64UrlSafe(m[2]).trim();
      if (uid.length === 0) {
        return {
          success: false,
          error: `create_instance namedQuery value: PropertyDefault '${propertyName}' has an empty query UID parameter. Nothing was created.`,
        };
      }
      uids.add(uid);
    }
    if (uids.size === 0) return { success: true };
    if (!this.namedQueryRunner) {
      return {
        success: false,
        error:
          "create_instance namedQuery value requires NamedQueryRunner injection (options.namedQueryRunner). Nothing was created.",
      };
    }
    const values: Record<string, string> = {};
    for (const uid of uids) {
      let scalar;
      try {
        scalar = await this.namedQueryRunner.runScalar(uid, {
          currentAsset: targetIRI,
        });
      } catch (error) {
        return {
          success: false,
          error: `create_instance namedQuery value: NamedQuery '${uid}' failed — ${error instanceof Error ? error.message : String(error)}. Nothing was created.`,
        };
      }
      if (scalar === null || scalar.value.trim().length === 0) {
        return {
          success: false,
          error: `create_instance namedQuery value: NamedQuery '${uid}' returned no value for the click-target. Nothing was created.`,
        };
      }
      values[uid] = scalar.kind === "iri" ? `"[[${scalar.value}]]"` : scalar.value;
    }
    return { success: true, values };
  }

  /**
   * req c03f9e3e — when `value` is a parameterised `targetRefProperty` marker,
   * decode its `<refKey>|<propKey>` parameter and return the `refKey` (the part
   * before the first `|`); otherwise `null`. Used by {@link preResolveTargetRefs}
   * to discover which of the click-target's own frontmatter refs must be
   * dereferenced for the second hop.
   */
  private static extractTargetRefPropertyRefKey(value: string): string | null {
    const m = value.match(PARAMETERISED_MARKER_RE);
    if (!m || m[1] !== "targetRefProperty") return null;
    const parameter = GroundingExecutor.decodeBase64UrlSafe(m[2]);
    const sep = parameter.indexOf("|");
    if (sep < 0) return null;
    const refKey = parameter.slice(0, sep);
    return refKey.length > 0 ? refKey : null;
  }

  /**
   * Issue #3220 — resolve a class reference to its canonical UUID at execution
   * time, falling back to the original ref when resolution is unavailable.
   *
   * Skips already-UUID refs (full-path resolution + the parser-layer bypass
   * #3212/#3214 already produce these). For label-form refs (the cold-start
   * gap), delegates to the injected {@link ClassLabelToUidResolver}; a missing
   * resolver, a `null`/empty result, or a thrown error all preserve the prior
   * label-form behaviour rather than failing the creation.
   */
  private async resolveClassRefToUid(classRef: string): Promise<string> {
    if (UUID_V4_RE.test(classRef)) return classRef;
    if (!this.classLabelToUid) return classRef;
    try {
      const uid = await this.classLabelToUid(classRef);
      return uid && uid.length > 0 ? uid : classRef;
    } catch {
      return classRef;
    }
  }

  /**
   * RFC v2 Phase 3b — Step 2 implementation. Apply ref-form PropertyDefaults
   * declared by the Grounding via `exocmd__Grounding_propertyDefault`.
   *
   * Higher-priority steps (userInput) already populated `properties`; this
   * step only writes keys not already set. Values flow from CommandResolver
   * (Phase 3a) either fully-resolved (e.g. `today` → `2026-05-23`) or as
   * `__SUBSTITUTE__<resolver-id>__<token-uid>__` markers for context-dependent
   * resolvers (`target`, `targetFolder`) that the executor swaps in at runtime.
   *
   * RFC 32445c1c removed the legacy Step 4 (copy-from-target + BLACKLIST).
   * PropertyDefault is now the only path that writes constants such as
   * `ems__Effort_status` into a newly created instance.
   */
  private applyPropertyDefaultStep(
    properties: Record<string, unknown>,
    propertyDefault: ReadonlyArray<PropertyDefaultResolved>,
    ctx: ResolverContext,
  ): void {
    for (const { propertyName, value } of propertyDefault) {
      if (properties[propertyName] !== undefined) continue;
      const resolved = this.resolveSubstitutionMarker(value, ctx);
      if (resolved === null || resolved === undefined) continue;
      // Special handling for known list-typed frontmatter keys (Obsidian
      // semantic): resolver may return string[] for `aliases`-shape writes.
      if (Array.isArray(resolved)) {
        if (resolved.length === 0) continue;
        properties[propertyName] = resolved;
        continue;
      }
      // Special wrap for exo__Instance_class — convention is YAML list with
      // single wikilink-form entry (Form C canonical, per Issue #3123).
      if (propertyName === "exo__Instance_class" && typeof resolved === "string") {
        properties[propertyName] = [resolved];
        continue;
      }
      properties[propertyName] = resolved;
    }
  }

  /**
   * RFC 727572d2 Q3 safety net (defense-in-depth). Selectively top-up any
   * essential primitive that PropertyDefaults did not cover, logging each
   * gap so vault-health regressions surface. The 4 essentials checked are:
   * exo__Asset_uid, exo__Asset_createdAt, exo__Asset_label, exo__Instance_class.
   *
   * Backlink top-up: when neither the grounding's explicit linkBackProperty
   * nor a Universal InheritanceRule has produced a backlink, write the
   * legacy `exo__Asset_prototype` default. Bug #5 returns in this degraded
   * state (Project will get the wrong key), but a corrupt asset is
   * preferable to a creation failure when the vault is unhealthy.
   *
   * Each top-up emits LoggingService.error so the unhealthy state is visible.
   */
  private applyMissingScalarPrimitives(
    properties: Record<string, unknown>,
    userInput: UserInput | undefined,
    groundingTargetClassUid: string | undefined,
    grounding?: GroundingDefinition,
    targetIRI?: string,
    targetFm?: Record<string, string | string[]> | null,
    targetFilePath?: string,
  ): void {
    const missing: string[] = [];

    if (properties.exo__Asset_uid === undefined) {
      properties.exo__Asset_uid = this.uidGen.next();
      missing.push("exo__Asset_uid");
    }

    if (properties.exo__Asset_createdAt === undefined) {
      properties.exo__Asset_createdAt = DateFormatter.toLocalTimestamp(
        this.clock.now(),
      );
      missing.push("exo__Asset_createdAt");
    }

    // exo__Asset_updatedAt: enforced last-modified invariant from birth (task
    // 1af85afd). Created assets carry updatedAt = createdAt. This is a SILENT
    // safety-net (NOT pushed to `missing`): the homoiconic Universal Default
    // Template PropertyDefault is the primary mechanism, but its absence is not
    // an "unhealthy vault" signal the way a missing uid/createdAt/label/class
    // is — the derived updatedAt = createdAt is always recoverable here. Keeping
    // it out of `missing` avoids a spurious unhealthy-state warning on every
    // create_instance until the template PD lands.
    if (properties.exo__Asset_updatedAt === undefined) {
      properties.exo__Asset_updatedAt = properties.exo__Asset_createdAt;
    }

    // RFC ce27e55d: also treat an empty / whitespace-only `exo__Asset_label`
    // written by an upstream PropertyDefault as "missing". Discovered during
    // UI smoke 2026-05-29 — Universal Default Template's PD #3
    // (`exo__Asset_label = $userInputLabel`) writes an empty literal when
    // userInput.label is undefined (one-click flow). That left labels blank
    // on disk because the `=== undefined` guard skipped my labelTemplate
    // fallback. Treat blank PropertyDefault result identically to absent.
    const labelIsBlank =
      typeof properties.exo__Asset_label === "string" &&
      properties.exo__Asset_label.trim().length === 0;
    if (properties.exo__Asset_label === undefined || labelIsBlank) {
      // RFC ce27e55d: labelTemplate fallback before the "Untitled" hardcoded.
      // Active when:
      //   - userInput has no `label` field (one-click flow, no input modal);
      //   - grounding declares `exocmd__Grounding_labelTemplate`;
      //   - substituteVariables succeeds (else fall through to "Untitled").
      //
      // Single source of truth for label decision (advisor adjustment): the
      // executor already owns the property-write at this point. Adding the
      // resolution in CommandExecutionFlow would split logic across two layers.
      let label: string | undefined = userInput?.label as string | undefined;
      if (label === undefined && grounding?.labelTemplate) {
        try {
          const substituted = this.substituteVariables(
            grounding.labelTemplate,
            targetIRI ?? "",
            userInput,
            targetFm ?? undefined,
            targetFilePath,
          );
          // Reviewer MEDIUM: empty / whitespace-only substitution result
          // would otherwise leak into `exo__Asset_label:` as a literally
          // empty value (worse than "Untitled"). Treat blank substituted
          // result as "no label" per RFC ce27e55d contract. Scoped only to
          // labelTemplate path — userInput.label `??` semantics preserved
          // (advisor round-2 — keep RFC diff minimal).
          if (substituted.trim().length > 0) {
            label = substituted;
          }
        } catch (error) {
          LoggingService.error(
            `[GroundingExecutor] labelTemplate substitution failed: ${error instanceof Error ? error.message : String(error)}. Falling back to "Untitled".`,
          );
        }
      }
      // A modal-submitted empty `userInput.label` ("") must not write a blank
      // label to disk nor escape the unhealthy-state signal: it is not
      // `undefined`, so `??` would keep it, and "" !== "Untitled". Treat any
      // blank resolved label as absent → "Untitled" fallback (which is then
      // flagged below). The labelTemplate path already guards blank at its
      // substitution site, so only the userInput.label === "" path reaches here.
      // `omitLabel` opt-in: for a class whose display name is DERIVED at render
      // time from an `exo__DisplayNameSpec`, an absent label is the intended end
      // state — a stored one would be duplicated, stale-prone data sitting next to
      // a spec that recomputes the name on every render. Honoured ONLY when
      // nothing resolved a label, so an explicit `userInput.label` (or a
      // `labelTemplate` that substitutes non-blank) still wins and takes the
      // normal path below. DELETE rather than leave the key: an upstream
      // PropertyDefault may have written a blank literal, and `exo__Asset_label: ""`
      // on disk is worse than either a name or no key at all. No label-derived
      // `aliases`, and no `missing[]` entry — the unhealthy-vault ERROR must not
      // fire for a designed outcome. Absent/`false` → byte-identical to before.
      //
      // ⛔ Branch, do NOT early-return: the `exo__Instance_class` top-up and the
      // `missing[]` report both live BELOW this block, and returning here would
      // silently skip them for every omit-label create.
      const omitLabelWins =
        grounding?.omitLabel === true &&
        (label === undefined || label.trim().length === 0);

      if (omitLabelWins) {
        delete properties.exo__Asset_label;
      } else {
        const finalLabel =
          label !== undefined && label.trim().length > 0 ? label : "Untitled";
        properties.exo__Asset_label = finalLabel;
        // ⛤ Test the CANONICAL spelling, not just the bare one. `createFrontmatter`
        // collapses `exo__Asset_aliases` onto `aliases` (req 869561bf), but that
        // happens LATER — so a template / propertyDefault / inheritance-rule
        // supplying the prefixed key would leave `properties.aliases` undefined
        // here, this guard would add the label-derived aliases anyway, and the
        // collapse would then keep whichever landed last. On origin/main both keys
        // survived (ugly, half-dead); silently dropping one would be worse.
        const aliasesAlreadySet = Object.keys(properties).some(
          (k) => canonicalYamlKey(k) === "aliases",
        );
        if (finalLabel !== "Untitled" && !aliasesAlreadySet) {
          properties.aliases = [finalLabel];
        }
        // Only the genuine degraded fallthrough ("Untitled") is an
        // unhealthy-state signal. Reaching this block is NORMAL for the one-click
        // / CLI flow: Universal Default Template PD #3 (`exo__Asset_label =
        // $userInputLabel`) writes an empty literal when no input modal supplies
        // a label, and the labelTemplate / userInput path above is the *designed*
        // completion — not a TS-fallback rescue. Pushing "exo__Asset_label" to
        // `missing[]` unconditionally falsely tripped the "Vault may be in an
        // unhealthy state" ERROR on every healthy labelTemplate-driven create
        // (bug-fix: false-alarm log). Flag only the real "Untitled" fallback.
        if (finalLabel === "Untitled") {
          missing.push("exo__Asset_label");
        }
      }
    }

    if (
      properties.exo__Instance_class === undefined &&
      groundingTargetClassUid
    ) {
      properties.exo__Instance_class = [`"[[${groundingTargetClassUid}]]"`];
      missing.push("exo__Instance_class");
    }

    if (missing.length > 0) {
      LoggingService.error(
        `[GroundingExecutor] Universal Default Template did not cover essential scalar primitives: ${missing.join(", ")}. Filled from legacy TS fallback. Vault may be in an unhealthy state — verify UniversalDefaultTemplate singleton is present and complete.`,
      );
    }
  }

  /**
   * Phase B top-up: legacy `exo__Asset_prototype` backlink default. Fires
   * ONLY when:
   *   - target asset known (targetIRI truthy)
   *   - no per-Grounding explicit linkBackProperty (writes its own value below)
   *   - no Universal/Grounding InheritanceRule has written a common backlink
   *     key (exo__Asset_prototype, ems__Effort_parent)
   *
   * This guards the safety net from double-writing backlink when the IR step
   * already produced one.
   *
   * req 0bb06beb — and it fires ONLY when the target IS a prototype. The old
   * comment framed the choice as «a corrupt asset is preferable to creation
   * failure»; that dilemma was false, because writing NOTHING was never on the
   * table. A missing backlink is a normal state, while an invented one is a lie
   * the graph then carries — measured at 112 assets across the three vaults,
   * each asserting `exo__Asset_prototype` toward a daily note / area / any class
   * without a backlink rule. The net is kept where it is truthful: a real
   * prototype whose Universal InheritanceRules are absent still gets its link.
   */
  private async applyMissingBacklinkTopUp(
    properties: Record<string, unknown>,
    grounding: GroundingDefinition,
    targetIRI: string,
    targetFilePath: string,
    targetFm?: Record<string, string | string[]> | null,
  ): Promise<void> {
    if (!targetIRI || grounding.linkBackProperty) return;
    if (
      properties.exo__Asset_prototype !== undefined ||
      properties.ems__Effort_parent !== undefined
    ) {
      return;
    }
    const backLinkTarget = GroundingExecutor.extractBacklinkTarget(
      targetIRI,
      targetFilePath,
    );
    // Issue #3561: the legacy exo__Asset_prototype default is a degraded-mode
    // safety net — it must fire ONLY when the new instance has no link back to
    // its creation target at all. An InheritanceRule may already have linked it
    // under a relationship key the two named checks above don't enumerate:
    // ems__Effort_area (Task/Project created on an Area) or ems__Area_parent
    // (child Area created on an Area). Maintaining a hard-coded key list is
    // exactly what went stale and produced #3561 (area IRs fire correctly, the
    // instance IS linked, yet the legacy default still wrote a spurious
    // exo__Asset_prototype=[[area]] + a red "No backlink rule fired" error).
    // Detect the link by VALUE instead: if any property already references the
    // target, the asset is not orphaned, so the legacy default (and its noisy
    // Bug #5 warning) must not fire. Future relationship keys are covered for
    // free, eliminating the stale-list bug class.
    if (GroundingExecutor.propertiesReferenceTarget(properties, backLinkTarget)) {
      return;
    }
    // req 0bb06beb — the gate. `exo__Asset_prototype` means «this asset was
    // instantiated from that prototype», so writing it toward a non-prototype
    // is false by definition. `targetFm` is only pre-read when the grounding
    // needed it (inheritanceRule / $target tokens / cloneTargetBody), and the
    // degraded path this net exists for is exactly the one where it was NOT —
    // so read the target here rather than defaulting to a guess. Unreadable or
    // unresolvable target → write nothing: an absent backlink is recoverable,
    // an invented one silently corrupts the graph.
    const fm =
      targetFm ?? (await this.readTargetFrontmatter(targetIRI, targetFilePath));
    if (!(await this.targetIsPrototype(fm))) return;
    // req 0bb06beb — UID-canon reference. `extractBacklinkTarget` falls back to
    // the full vault path for a label-named target, which breaks the moment the
    // target is renamed or moved. The asset's own uid is stable, so prefer it.
    // The raw value may still carry YAML quoting (`exo__Asset_uid: "<uid>"`),
    // which would nest inside the wikilink and corrupt the reference.
    const rawUid = fm?.["exo__Asset_uid"];
    const uid =
      typeof rawUid === "string"
        ? rawUid
            .trim()
            .replace(/^['"]+|['"]+$/g, "")
            .trim()
        : "";
    const canonicalTarget = uid.length > 0 ? uid : backLinkTarget;
    properties.exo__Asset_prototype = `"[[${canonicalTarget}]]"`;
    LoggingService.error(
      "[GroundingExecutor] No backlink rule fired (Universal IRs absent or no class match). Falling back to legacy exo__Asset_prototype default — the target is a prototype, so the link is valid.",
    );
  }

  /**
   * req 0bb06beb — read the click-target's frontmatter on the degraded backlink
   * path, where `executeCreateInstance` had no reason to read it earlier. Any
   * failure yields `null`, which the caller treats as «cannot confirm» and so
   * writes no backlink at all.
   */
  private async readTargetFrontmatter(
    targetIRI: string,
    targetFilePath: string,
  ): Promise<Record<string, string | string[]> | null> {
    // Prefer the caller's path verbatim — `resolveTargetPath` normalises it for
    // wikilink use (strips a leading slash and the `.md`), which is exactly what
    // a file reader must NOT receive. Fall back to deriving it from the IRI so
    // the IRI-only call shape (Issue #3195's fallback branch) is covered too.
    let path = targetFilePath;
    if (!path) {
      const base = GroundingExecutor.resolveTargetPath(targetIRI, "");
      if (!base) return null;
      path = /\.md$/i.test(base) ? base : `${base}.md`;
    }
    try {
      // Issue #4601 — past the empty gap: "" reads as «not a prototype» and
      // the backlink is silently dropped.
      const content = await this.readPastEmptyGap(path);
      return this.frontmatterService.parseObject(content) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * req 0bb06beb — true when the click-target is a prototype, i.e. one of its
   * `exo__Instance_class` refs is `exo__Prototype` or reaches it through
   * `exo__Class_superClass`.
   *
   * The walk (rather than a `*Prototype` name-suffix test) is deliberate: the
   * suffix heuristic is exactly what req 5579ffa1 de-hacked, because a prototype
   * subclass need not be named `…Prototype`. Class refs are UID-form under
   * UID-canon (`[[<uid>]]` — verified on live prototypes), so the label is not
   * available inline and the class asset has to be dereferenced.
   */
  private async targetIsPrototype(
    targetFm: Record<string, string | string[]> | null | undefined,
  ): Promise<boolean> {
    if (!targetFm) return false;
    const refs = this.resolveClassRefsFromFrontmatter(targetFm);
    const seen = new Set<string>();
    for (const ref of refs) {
      if (await this.classRefReachesPrototype(ref, 0, seen)) return true;
    }
    return false;
  }

  /**
   * req 0bb06beb — depth- and cycle-bounded `exo__Class_superClass` walk looking
   * for `exo__Prototype`. Without a wired {@link RefToFrontmatterResolver} only
   * the inline label form can be judged, and an unresolvable class yields
   * `false` (fail-closed — see {@link applyMissingBacklinkTopUp}).
   */
  private async classRefReachesPrototype(
    ref: string,
    depth: number,
    seen: Set<string>,
  ): Promise<boolean> {
    if (depth > GroundingExecutor.MAX_PROTOTYPE_CLASS_WALK_DEPTH) return false;
    const trimmed = ref.trim();
    if (!trimmed || seen.has(trimmed)) return false;
    seen.add(trimmed);
    // `<uid>|<label>` and bare `<label>` both carry the label inline.
    const parts = trimmed.split("|");
    const key = parts[0].trim();
    const inlineLabel = (parts[1] ?? parts[0]).trim();
    if (inlineLabel === GroundingExecutor.PROTOTYPE_CLASS_LABEL) return true;
    if (!this.refToFrontmatter || !key) return false;
    let classFm: Record<string, unknown> | null;
    try {
      classFm = await this.refToFrontmatter(key);
    } catch {
      return false;
    }
    if (!classFm) return false;
    if (
      String(classFm["exo__Asset_label"] ?? "").trim() ===
      GroundingExecutor.PROTOTYPE_CLASS_LABEL
    ) {
      return true;
    }
    const supers = classFm["exo__Class_superClass"];
    const list = Array.isArray(supers)
      ? supers
      : supers === undefined || supers === null
        ? []
        : [supers];
    for (const parent of list) {
      const inner = this.extractWikilinkInner(String(parent));
      if (inner && (await this.classRefReachesPrototype(inner, depth + 1, seen))) {
        return true;
      }
    }
    return false;
  }

  /**
   * Issue #3561 — true when any property value already references `target` in
   * wikilink form (`[[<target>]]`), under ANY property name. Lets
   * {@link applyMissingBacklinkTopUp} recognise that an InheritanceRule already
   * linked the new instance to its creation target (ems__Effort_area /
   * ems__Area_parent / ems__Effort_parent / exo__Asset_prototype, or any future
   * relationship key) so the legacy prototype default is not written redundantly.
   * Multi-valued (array) properties are scanned element-wise.
   */
  private static propertiesReferenceTarget(
    properties: Record<string, unknown>,
    target: string,
  ): boolean {
    if (!target) return false;
    // `target` is the fully-bracketed wikilink inner emitted by
    // extractBacklinkTarget (a full UUID under UID-canon, or a whitelisted path
    // form). Because the needle is fully bracketed, `[[A]]` is a substring of
    // `[[B]]` only when A === B — substring match cannot alias one target onto
    // another.
    const needle = `[[${target}]]`;
    const refs = (v: unknown): boolean =>
      typeof v === "string" && v.includes(needle);
    for (const value of Object.values(properties)) {
      if (refs(value)) return true;
      if (Array.isArray(value) && value.some(refs)) return true;
    }
    return false;
  }

  /**
   * Swap context-dependent SubstitutionToken markers for runtime-resolved
   * values. Non-marker strings pass through unchanged.
   *
   * - `__SUBSTITUTE__target__<uid>__` → `"[[<target-uid>]]"` where target-uid is
   *   the canonical UID-or-path emitted by {@link extractBacklinkTarget}.
   * - `__SUBSTITUTE__targetFolder__<uid>__` → vault-relative folder portion of
   *   `targetFilePath`. Empty string when target is at vault root.
   *
   * Unknown markers (defensive — parser whitelists resolver-ids upstream) and
   * non-marker strings are returned unchanged so production callers keep
   * receiving the parser's literal output.
   */
  private resolveSubstitutionMarker(
    value: string,
    ctx: ResolverContext,
  ): string | string[] | null {
    // Parameterised marker (RFC 727572d2 — TokenInvocation form)
    const pmatch = value.match(PARAMETERISED_MARKER_RE);
    if (pmatch) {
      const resolverId = pmatch[1];
      const encodedParam = pmatch[2];
      const parameter = GroundingExecutor.decodeBase64UrlSafe(encodedParam);
      const fn = getResolver(resolverId);
      if (!fn) {
        LoggingService.warn(
          `[GroundingExecutor] Parameterised marker references unknown resolver '${resolverId}' — value left as marker.`,
        );
        return value;
      }
      return fn(ctx, parameter);
    }

    // Plain marker (RFC v2 + RFC 727572d2 non-parameterised context-dependent)
    const match = value.match(SUBSTITUTION_MARKER_RE);
    if (!match) return value;
    const resolverId = match[1];

    // Special-case `target` / `targetFolder` — they need GroundingExecutor's
    // strip-canon helper (#3195) to emit bare UID rather than full path. The
    // registry can't reach the private static; instead the executor short-
    // circuits these two and delegates only the new vocabulary to the
    // registry.
    if (resolverId === "target") {
      const targetIRI = ctx.targetIRI ?? "";
      const targetFilePath = ctx.targetFilePath ?? "";
      const bare = GroundingExecutor.extractBacklinkTarget(
        targetIRI,
        targetFilePath,
      );
      return `"[[${bare}]]"`;
    }
    // req c0122d7f — `createdInstance`: the asset an EARLIER step of the
    // enclosing composite created, as a property VALUE. Same special-case
    // rationale as `target` above: it needs the private strip-canon helper, so
    // it lives here rather than in the registry.
    //
    // Returning `null` (not "" and not the marker) when nothing has been
    // created is load-bearing: `applyPropertyDefaultStep` treats null as
    // "skip this entry", so the property stays ABSENT instead of silently
    // receiving the click-target.
    if (resolverId === "createdInstance") {
      const createdPath = ctx.createdInstancePath ?? "";
      if (!createdPath) return null;
      const bare = GroundingExecutor.extractBacklinkTarget("", createdPath);
      return `"[[${bare}]]"`;
    }
    if (resolverId === "targetFolder") {
      const targetFilePath = ctx.targetFilePath ?? "";
      if (!targetFilePath) return "";
      const normalized = targetFilePath.replace(/^\/+/, "");
      const slashIdx = normalized.lastIndexOf("/");
      return slashIdx >= 0 ? normalized.slice(0, slashIdx) : "";
    }

    const fn = getResolver(resolverId);
    if (!fn) {
      LoggingService.warn(
        `[GroundingExecutor] Marker references unknown resolver '${resolverId}' — value left as marker.`,
      );
      return value;
    }
    return fn(ctx);
  }

  /**
   * URL-safe base64 decoder for {@link PARAMETERISED_MARKER_RE} payload.
   * Mirrors the encoder in CommandResolver.buildParameterisedMarker.
   */
  private static decodeBase64UrlSafe(encoded: string): string {
    // base64ToUtf8 re-pads internally — only the url-safe alphabet needs
    // normalising here.
    return base64ToUtf8(encoded.replace(/-/g, "+").replace(/_/g, "/"));
  }

  /**
   * RFC v2 Phase 3b — Step 3 implementation. Apply ref-form InheritanceRules
   * declared by the Grounding via `exocmd__Grounding_inheritanceRule`.
   *
   * Resolution per RFC v2 §Precedence:
   *   1. Filter rules where `targetClassCondition` is absent OR matches one of
   *      the target's classes (`exo__Instance_class` is multi-valued).
   *   2. Filter out rules where ANY `targetClassExclusion` matches a target class.
   *   3. Sort by `priority` desc (stable — JS Array.sort is stable since ES2019).
   *   4. Apply: for each rule, read `sourcePropertyName` from target frontmatter,
   *      write it to `targetPropertyName` on the new instance — only if no
   *      higher-priority step (userInput / PropertyDefault) already set it.
   *      Higher-priority rules within Step 3 also win because the
   *      `properties[key] !== undefined` guard fires once any rule has written.
   *
   * RFC 32445c1c removed the legacy Step 4; InheritanceRule is now the only
   * pathway for properties like `ems__Effort_area` / `ems__Effort_parent` to
   * land on a new instance — explicit and declarative, no implicit copy.
   *
   * Source-value formatting handles two common shapes:
   * - Bare UUID (e.g. target's `exo__Asset_uid`) → wrapped as `"[[<uid>]]"`
   *   so the new asset's frontmatter receives a valid wikilink.
   * - Already wikilink-form (e.g. target's `exo__Asset_isDefinedBy`) → passed
   *   through `reformatWikilink` for YAML round-trip safety.
   */
  private async applyInheritanceRuleStep(
    properties: Record<string, unknown>,
    inheritanceRule: ReadonlyArray<InheritanceRuleResolved>,
    targetFm: Record<string, string | string[]>,
  ): Promise<void> {
    const targetClassNames = this.extractTargetClassNames(targetFm);

    const applicable: InheritanceRuleResolved[] = [];
    for (const rule of inheritanceRule) {
      const conditionOk = await this.inheritanceConditionMatches(
        rule.targetClassCondition,
        rule.targetClassConditionUid,
        targetClassNames,
      );
      if (!conditionOk) continue;
      const excluded = await this.inheritanceExclusionMatches(
        rule.targetClassExclusion,
        rule.targetClassExclusionUids,
        targetClassNames,
      );
      if (excluded) continue;
      applicable.push(rule);
    }

    // Sort by priority descending; JS Array.sort is stable (ES2019+), so equal
    // priorities preserve the authoring/triple-store order — deterministic.
    applicable.sort((a, b) => b.priority - a.priority);

    for (const rule of applicable) {
      if (properties[rule.targetPropertyName] !== undefined) continue;
      const sourceValue = targetFm[rule.sourcePropertyName];
      if (sourceValue === undefined || sourceValue === null) continue;
      properties[rule.targetPropertyName] = this.formatInheritedValue(
        sourceValue,
      );
    }
  }

  /**
   * Check if a class condition matches any of the target's classes. Absent
   * condition (no label AND no UID) = unconditional rule (always matches).
   */
  private async inheritanceConditionMatches(
    conditionLabel: string | undefined,
    conditionUid: string | undefined,
    targetClassNames: string[],
  ): Promise<boolean> {
    if (!conditionLabel && !conditionUid) return true;
    return this.classRefMatchesAny(conditionLabel, conditionUid, targetClassNames);
  }

  /**
   * A rule is excluded when ANY excluded class matches the target. The UID and
   * label exclusion sets are checked independently (Issue #3562 — they are not
   * a positional parallel; either set alone is sufficient to exclude).
   */
  private async inheritanceExclusionMatches(
    exclusionLabels: readonly string[],
    exclusionUids: readonly string[] | undefined,
    targetClassNames: string[],
  ): Promise<boolean> {
    for (const uid of exclusionUids ?? []) {
      if (uid && targetClassNames.includes(uid)) return true;
    }
    for (const label of exclusionLabels) {
      if (await this.classRefMatchesAny(label, undefined, targetClassNames)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Match a class ref — carried as an optional UID-canon form and/or an
   * optional label — against the target's class names.
   *
   * Issue #3562: the UID-canon direct check runs FIRST and needs no external
   * resolver, so a UID-canon condition (`[[82c74542-...]]`) matches a UID-canon
   * target class immediately — even right after `Apply profile`, before the
   * Obsidian `metadataCache` (which backs `classLabelToUid`) has indexed the
   * freshly-mounted class TBox. Previously the only bridge was the label→UID
   * resolver, which lags post-apply and silently skipped conditional
   * inheritance rules (orphaning child areas/tasks) until the next reload.
   *
   * The label-direct and resolver paths remain as fallbacks for legacy
   * label-form data (target authored `[[ems__Area]]`, or a condition that has
   * no UID-canon form). Resolver absence / failure degrades gracefully.
   */
  private async classRefMatchesAny(
    label: string | undefined,
    uid: string | undefined,
    targetClassNames: string[],
  ): Promise<boolean> {
    // 1. UID-canon direct match — resolver-free, fresh immediately post-apply.
    if (uid && targetClassNames.includes(uid)) return true;
    // 2. Label-direct match — target authored in legacy label form.
    if (label && targetClassNames.includes(label)) return true;
    // 3. Fallback: bridge label→UID via the injected resolver (Obsidian
    //    metadataCache in the plugin / fs scan in the CLI). Lags right after
    //    apply, hence steps 1-2 above.
    if (label && this.classLabelToUid) {
      try {
        const resolvedUid = await this.classLabelToUid(label);
        if (
          resolvedUid &&
          resolvedUid.length > 0 &&
          targetClassNames.includes(resolvedUid)
        ) {
          return true;
        }
      } catch {
        // Resolver failures degrade gracefully — direct matches still applied.
      }
    }
    return false;
  }

  /**
   * Extract bare class refs from target's `exo__Instance_class` frontmatter
   * entry. Handles both string and array forms; unwraps `[[<inner>]]` and
   * `[[<inner>|<alias>]]` wikilink shapes; strips surrounding YAML quotes.
   */
  private extractTargetClassNames(
    targetFm: Record<string, string | string[]>,
  ): string[] {
    const raw = targetFm["exo__Instance_class"];
    if (raw === undefined || raw === null) return [];
    const arr = Array.isArray(raw) ? raw : [raw];
    const out: string[] = [];
    for (const item of arr) {
      const inner = this.extractWikilinkInner(String(item));
      if (inner) out.push(inner);
    }
    return out;
  }

  private extractWikilinkInner(s: string): string {
    const m = s.match(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/);
    if (m) return m[1].trim();
    return s.replace(/^["']|["']$/g, "").trim();
  }

  /**
   * Format an inherited source value for the new instance's frontmatter.
   *
   * - Already wikilink-form (`"[[...]]"` / `[[...]]`) → `reformatWikilink`
   *   ensures YAML-quoted round-trip.
   * - Bare UUID v4 (e.g. target's `exo__Asset_uid`) → wrap as `"[[<uid>]]"`
   *   so the new asset receives a valid wikilink (per RFC v2 InheritanceRule
   *   asset description for `ems__Effort_area` / `ems__Effort_parent`).
   * - Anything else (literal scalar) → pass-through.
   * - Array source → element-wise scalar formatting.
   */
  private formatInheritedValue(
    value: string | string[],
  ): string | string[] {
    if (Array.isArray(value)) {
      return value.map((item) => this.formatInheritedScalar(String(item), true));
    }
    return this.formatInheritedScalar(String(value), false);
  }

  private formatInheritedScalar(value: string, asSequenceItem: boolean): string {
    if (/^"?\[\[.+\]\]"?$/.test(value)) {
      return this.reformatWikilink(value);
    }
    if (UUID_V4_RE.test(value)) {
      return `"[[${value}]]"`;
    }
    // A block scalar arrives as RAW text (`|-\n  body`, issue #4379); the new
    // asset's writer quotes whatever it is handed, so copy the VALUE — raw, the
    // header and the indentation would become part of the inherited text.
    return decodeYamlBlockScalar(value, asSequenceItem);
  }

  private reformatWikilink(value: string): string {
    if (value.startsWith('"[[') && value.endsWith(']]"')) return value;
    if (value.startsWith("[[") && value.endsWith("]]")) return `"${value}"`;
    return value;
  }

  private async executeStep(
    step: GroundingDefinition,
    targetIRI: string,
    filePath: string,
    userInput: UserInput | undefined,
    depth: number,
    /** req c0122d7f — see {@link executeComposite}'s `inheritedCreatedPath`. */
    createdInstancePath?: string,
  ): Promise<ExecutionResult> {
    // For composite steps, use recursive execute with depth tracking
    if (step.type === GroundingType.COMPOSITE) {
      return this.executeComposite(
        step,
        targetIRI,
        filePath,
        userInput,
        depth,
        createdInstancePath,
      );
    }
    return this.execute(
      step,
      targetIRI,
      filePath,
      userInput,
      createdInstancePath,
    );
  }

  // -- Private: created-path resolution --

  /**
   * Ticket 3ea02b15 (#4211) — map each path recorded at creation time to where
   * the file actually is once the whole composite has run.
   *
   * A composite may RELOCATE an asset it created (re-anchor
   * `exo__Asset_isDefinedBy`, then `service_call repairFolder`), and the path
   * captured by the create step then points at a file that no longer exists —
   * `apply --json` surfaced it and the caller 404s inside the same call. The
   * UUID-canon basename survives the move, so it is the lookup key: the path is
   * derived, the identity is not.
   *
   * Cost: the vault listing is fetched LAZILY and at most once, only when a
   * recorded path is actually gone. A composite that moves nothing — the
   * overwhelming majority — performs one `fileExists` per created asset and no
   * listing at all.
   *
   * Fail-safe on ambiguity: when the basename matches more than one file the
   * recorded path is kept unchanged. Guessing between candidates would be worse
   * than the stale path, because the caller can still detect a missing file
   * whereas it cannot detect a confidently wrong one.
   */
  private async resolveCreatedPaths(
    paths: readonly string[],
  ): Promise<string[]> {
    const resolved: string[] = [];
    let vaultListing: string[] | undefined;

    for (const recordedPath of paths) {
      if (await this.fileReader.fileExists(recordedPath)) {
        resolved.push(recordedPath);
        continue;
      }
      const basename = recordedPath.slice(recordedPath.lastIndexOf("/") + 1);
      if (basename.length === 0) {
        resolved.push(recordedPath);
        continue;
      }
      try {
        vaultListing ??= await this.fileReader.getMarkdownFiles();
      } catch {
        // The listing THREW. Not a hedge against an adapter that lacks the
        // method — `getMarkdownFiles` is required by `IFileSystemReader`, so no
        // such implementation exists. Keep the recorded path rather than fail
        // the composite, which SUCCEEDED: surfacing is not worth losing the run.
        resolved.push(recordedPath);
        continue;
      }
      const matches = vaultListing.filter(
        (candidate) =>
          candidate.slice(candidate.lastIndexOf("/") + 1) === basename,
      );
      resolved.push(matches.length === 1 ? matches[0] : recordedPath);
    }

    return resolved;
  }

  // -- Private: Rollback --

  private async rollback(
    originalContent: string | undefined,
    filePath: string,
    _completedSteps: number[],
    createdPaths: readonly string[] = [],
  ): Promise<void> {
    // Restore the click-target source file to its pre-composite content.
    // Skipped when there was nothing on disk to begin with (e.g. service_call-
    // only composites where filePath never existed).
    //
    // Issue #4601 — a ZERO-LENGTH snapshot is not restored. The snapshot is
    // read past the empty gap, so a zero-length one means the file stayed
    // empty through the whole re-read ladder: either it really was empty, or
    // another writer held it empty that long. The two cannot be told apart,
    // and writing "" back would empty an asset in the second case. The price
    // is paid in the first: a failed composite on a file that really was
    // empty leaves whatever its steps wrote instead of emptying it again.
    if (originalContent !== undefined && originalContent.length > 0) {
      try {
        await this.fileWriter.updateFile(filePath, originalContent);
      } catch (rollbackError) {
        // Log rollback failure but do not throw — prevents masking the original error
        LoggingService.error(
          `[GroundingExecutor] Rollback failed for ${filePath}`,
          rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError)),
        );
      }
    }

    // Issue #3921 — best-effort remove any assets a successful EARLIER
    // create_instance step wrote to disk before a later step failed. Without
    // this the created files are orphaned (partial-composite artifacts). Each
    // delete is fail-soft: a failure is logged and swallowed so it never masks
    // the original step error nor blocks the source-restore above. `createdPaths`
    // only ever holds newly-created instance paths (each a fresh-UID
    // `<folder>/<uid>.md` from executeCreateInstance) — never the click-target
    // `filePath` — so this cannot delete the source asset. Runs regardless of
    // whether `originalContent` was defined, so created files are cleaned up
    // even when the click-target had no on-disk content.
    for (const createdPath of createdPaths) {
      try {
        await this.fileWriter.deleteFile(createdPath);
      } catch (deleteError) {
        LoggingService.error(
          `[GroundingExecutor] Rollback: failed to delete orphaned created asset ${createdPath}`,
          deleteError instanceof Error ? deleteError : new Error(String(deleteError)),
        );
      }
    }
  }

  // -- Private: Variable Substitution --

  /**
   * ems__Bug cb0e8c14 — apply `substitute` to every STRING value of a parsed
   * JSON template (recursively through arrays and objects). Object keys and
   * non-string scalars are returned unchanged, so a substituted value can never
   * add, rename or drop a key of the payload.
   */
  private substitutePayloadStrings(
    node: unknown,
    substitute: (s: string) => string,
  ): unknown {
    if (typeof node === "string") return substitute(node);
    if (Array.isArray(node)) {
      return node.map((item) => this.substitutePayloadStrings(item, substitute));
    }
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
        // defineProperty, not assignment: a `__proto__` key from JSON.parse is
        // an own data property and must stay one (assignment would set the
        // prototype instead).
        Object.defineProperty(out, key, {
          value: this.substitutePayloadStrings(item, substitute),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    return node;
  }

  /**
   * Substitute custom variables in grounding values.
   * Same variables as PreconditionEvaluator for consistency.
   *
   * - $target → targetIRI (no angle brackets — this is a value, not SPARQL)
   * - $now → current ISO 8601 UTC timestamp (with milliseconds and Z suffix)
   * - $nowLocal → current local timestamp (YYYY-MM-DDTHH:mm:ss, no ms, no tz) —
   *   matches the canonical `DateFormatter.toLocalTimestamp()` output, so
   *   composite groundings (Mark Done, Start Effort, etc.) write the same
   *   shape as every other effort/asset timestamp in the codebase.
   * - $today → current date (YYYY-MM-DD)
   * - $nowCompact → current local timestamp with minute precision in
   *   filename-safe dash-form (YYYY-MM-DD-HH-mm). Powers RFC ce27e55d
   *   one-click labelTemplate use-case
   *   (`$target.exo__Asset_label $nowCompact`).
   * - $todayStart → today at local midnight (YYYY-MM-DDT00:00:00, no TZ) —
   *   matches `DateFormatter.getTodayStartTimestamp()`. A declarative
   *   `property_set` with `$todayStart` is byte-identical to the legacy
   *   `planOnToday` service_call output (removed in Issue #3136). #3811 aligned
   *   the SubstitutionToken `$todayStart` (registry + CommandResolver parse-time)
   *   to this same timezone-naive shape — the former Z-instant form
   *   (`...T00:00:00.000Z`) is gone, so all three `$todayStart` paths agree.
   * - $targetFolder → parent folder (vault-relative) of the $target file.
   *   Resolves to empty string when target is at the vault root. Available
   *   only when callers pass `targetFilePath`; fail-fast otherwise.
   * - $input / $value → userInput.value (RFC-028 Findings 3+4) — powers
   *   "Set Planned Start/End", "Set Scheduled Date", "Set Result" buttons.
   *   Substituted only when userInput.value is defined; callers must gate
   *   missing-input at the executePropertySet layer for fail-loud semantics.
   * - $input.<key> → userInput[<key>] (Issue #3779) — named-input substitution
   *   that lets a vault grounding reference an inputSchema-declared input by
   *   name (e.g. `$input.label`, `$input.parent`) instead of the single
   *   anonymous `$input`/`$value` slot. MUST run before the bare `$input`/
   *   `$value` substitution (more-specific first). A key whose value is
   *   undefined/null is left untouched so executePropertySet's placeholder
   *   gate fails loud rather than persisting a half-substituted literal.
   */
  substituteVariables(
    value: string,
    targetIRI: string,
    userInput?: UserInput,
    targetFrontmatter?: Record<string, string | string[]>,
    targetFilePath?: string,
  ): string {
    const date = this.clock.now();
    const now = date.toISOString();
    const nowLocal = DateFormatter.toLocalTimestamp(date);
    // Feature ec15f83e / req 57b03ab3 — `$today` denotes the instance's nominal
    // DAY, which is the chosen target date (reserved `plannedDate` userInput),
    // defaulting to today's LOCAL calendar day (req 26d79c70 / #3809 — reuse the
    // already-read `date` so the LOCAL getters slice the same instant as the
    // rest of this method). `$now`/`$nowLocal`/`$nowCompact` stay the real clock
    // time (createdAt etc. unaffected).
    const today = this.resolveInstanceDate(userInput, date);
    // `$todayStart` = today's local day at midnight, timezone-naive
    // (YYYY-MM-DDT00:00:00) — matches DateFormatter.getTodayStartTimestamp; now
    // that `today` is the LOCAL day it is local-day-consistent (req 26d79c70).
    const todayStart = `${today}T00:00:00`;
    // RFC ce27e55d $nowCompact: filename-safe minute-precision form derived
    // from nowLocal slices. nowLocal = "YYYY-MM-DDTHH:mm:ss" → indices 0..10
    // = date, 11..13 = hour, 14..16 = minute.
    const nowCompact = `${nowLocal.slice(0, 10)}-${nowLocal.slice(11, 13)}-${nowLocal.slice(14, 16)}`;

    // Issue #3132: `$target.<propertyName>` reads from target asset
    // frontmatter. MUST run before bare `$target` substitution (more-specific
    // first), otherwise `$target.foo` would become `<IRI>.foo`. If
    // targetFrontmatter is not supplied (e.g. legacy property_set call sites),
    // any `$target.<prop>` token throws — fail-loud, never silently emits a
    // half-substituted literal.
    // req c0122d7f — `$createdInstance` is NOT part of this vocabulary. It is
    // resolved by `resolveSubstitutionMarker` from its `__SUBSTITUTE__` marker
    // form, which only the PropertyDefault path of a `create_instance` step
    // produces. A `property_set` writing `targetValueSubstitution:
    // "$createdInstance"` therefore reaches here unresolved — and before this
    // guard it was written out as a LITERAL, silently.
    //
    // Fail loud instead, in the same shape as the `$target.<prop>` guard below:
    // the token is new with this req (0 occurrences on the base revision), so no
    // existing grounding can be broken by refusing it.
    if (/\$createdInstance\b/.test(value)) {
      throw new Error(
        `$createdInstance is not supported here (asset IRI: ${targetIRI}). ` +
          `The token resolves only in a create_instance step's PropertyDefault ` +
          `(exocmd__PropertyDefault → exocmd__SubstitutionToken with resolver ` +
          `'createdInstance'), where the composite executor supplies the created path.`,
      );
    }
    let result = value.replace(/\$target\.([A-Za-z_][\w]*)/g, (_, prop) => {
      if (!targetFrontmatter) {
        throw new Error(
          `$target.${prop} substitution requires target frontmatter context; ` +
            `none was supplied (asset IRI: ${targetIRI})`,
        );
      }
      const fmValue = targetFrontmatter[prop];
      if (fmValue === undefined || fmValue === null) {
        throw new Error(
          `$target.${prop} is undefined on asset ${targetIRI}`,
        );
      }
      if (Array.isArray(fmValue)) {
        // Array properties cannot be substituted into a scalar position —
        // refuse rather than emit YAML-like `[a, b]` literal.
        throw new Error(
          `$target.${prop} resolved to an array on asset ${targetIRI}; ` +
            `only scalar properties are supported for substitution`,
        );
      }
      // `parseObject` is textual — the value arrives as the RAW scalar text,
      // quotes and escapes included. Decode it to the string VALUE (ticket
      // 4f226028): stripping only the outer quotes left interior escapes
      // (`\"`, `\\`) in the substituted text, so every consumer that
      // re-quotes the result (`property_set` / `property_append` /
      // `labelTemplate` → `quoteYamlString`) double-escaped it.
      return decodeYamlQuotedScalar(String(fmValue));
    });

    // $targetFolder is resolved BEFORE the generic `$target` substitution so
    // the latter does not consume the `$target` prefix and leave `Folder`
    // behind. Same applies to $todayStart vs $today below.
    if (/\$targetFolder\b/.test(result)) {
      if (!targetFilePath) {
        throw new Error(
          "$targetFolder substitution requires targetFilePath context; " +
            "none was supplied (asset IRI: " + targetIRI + ")",
        );
      }
      const normalized = targetFilePath.replace(/^\/+/, "");
      const slashIdx = normalized.lastIndexOf("/");
      const targetFolder = slashIdx >= 0 ? normalized.slice(0, slashIdx) : "";
      result = result.replace(/\$targetFolder\b/g, targetFolder);
    }

    result = result
      .replace(/\$target/g, targetIRI)
      // $nowCompact MUST run before $nowLocal/$now (more-specific first) —
      // otherwise the $now prefix would be consumed and leave the "Compact"
      // tail in the output. RFC ce27e55d.
      .replace(/\$nowCompact\b/g, nowCompact)
      .replace(/\$nowLocal/g, nowLocal)
      .replace(/\$now/g, now)
      .replace(/\$todayStart\b/g, todayStart)
      .replace(/\$today/g, today);

    // Input substitution — anonymous `$input`/`$value` → userInput.value;
    // named `$input.<key>` → userInput[<key>] (Issue #3779). Done in a SINGLE
    // regex pass so a resolved value that itself contains a "$input"/"$value"
    // substring is NOT re-scanned and clobbered by a later pass (#3779 review):
    // String.replace advances through the original string and never re-examines
    // inserted replacement text. The alternation tries the named form first so
    // the bare branch never consumes the `$input` prefix of `$input.<key>`. An
    // absent input leaves its placeholder untouched (the executePropertySet
    // template gate then fails loud).
    if (userInput) {
      const ir = userInput as Record<string, unknown>;
      result = result.replace(
        /\$input\.([A-Za-z_]\w*)|\$(?:input|value)\b/g,
        (whole, namedKey?: string) => {
          const v = namedKey !== undefined ? ir[namedKey] : ir.value;
          return v === undefined || v === null ? whole : String(v);
        },
      );
    }

    return result;
  }

  /**
   * Issue #4603 — reads list items in the form the target property's declared
   * range calls for.
   *
   * `append-instance-class --input '{"class":"<uid>"}'` wrote `- "<uid>"`: a
   * string, not a link. The file reads fine and the command reports success,
   * but nothing that follows wikilinks sees the class. `property_set` never had
   * this problem for references — its `targetValueRef` is a reference by
   * contract and the executor wraps it — while `property_append` /
   * `property_replace` have one untyped expression and wrote whatever it
   * resolved to.
   *
   * The contract is already in the vault: the property DEFINITION declares its
   * range. When that range is a class (see `rangeDeclaresReferences`), a bare
   * canonical uid can only mean a reference to that asset, so it is read as
   * `[[<uid>]]` — in lower case, the form asset files are named in and links
   * to them are written in (438,714 uid links in the frontmatter of three live
   * vaults, none with an upper-case letter, 2026-12-02), so that an upper-case
   * uid does not pass the dedup as a second link to the same asset. The
   * comparison itself stays case-sensitive: a link STORED in upper case is
   * therefore not met by the lower-case link this writes.
   *
   * Deliberately narrow:
   *   - only a BARE CANONICAL UID is rewritten. A wikilink is already one;
   *     anything else (a label, prose) is left exactly as it arrived — this is
   *     a normalisation of one unambiguous form, not a validator;
   *   - with no `declaredRanges` port (tests, headless callers without a TBox)
   *     or no class range for the property, the value is returned untouched, so
   *     those paths stay byte-identical to what they wrote before;
   *   - the range is looked up only for a value that IS a bare uid, and once
   *     per step however many values ask (a replace asks for `from` and `to`),
   *     so an ordinary append costs no lookup at all.
   *
   * `targetProperty` is the frontmatter key: both callers index the parsed
   * frontmatter by it, and the resolver keys its map the same way.
   */
  private declaredListItemReader(
    targetProperty: string,
  ): (plain: string) => Promise<string> {
    let takesReferences: Promise<boolean> | undefined;
    return async (plain: string): Promise<string> => {
      const declaredRanges = this.declaredRanges;
      if (!UUID_CANON_RE.test(plain) || declaredRanges === undefined) {
        return plain;
      }
      takesReferences ??= declaredRanges([targetProperty]).then((ranges) =>
        rangeDeclaresReferences(ranges.get(targetProperty)),
      );
      return (await takesReferences) ? `[[${plain.toLowerCase()}]]` : plain;
    };
  }

  /**
   * Append a resolved value to a frontmatter array property with Set-based
   * dedup. Issue #3132 — declarative replacement for `service_call` /
   * `copyLabelToAliases` (Homoiconicity Invariant Q1).
   *
   * Reads:
   * - `grounding.targetProperty` — array property to append to (e.g. `aliases`).
   * - `grounding.appendExpression` — value to append, with substituteVariables
   *   resolution (supports `$target.<prop>` dotted-property reads from target
   *   asset frontmatter). RFC 918a2b65 Phase 4 typed predicate (canonical).
   *
   * Behavior:
   * - Empty / missing array → write `[resolvedValue]`.
   * - Existing array without value → append.
   * - Existing array containing value → no-op (idempotent — Set-based dedup).
   * - A bare canonical uid for a property whose declared range is a class is
   *   read, compared and written as `[[<uid>]]` (issue #4603,
   *   `declaredListItemReader`).
   *
   * Errors (plain Error with structured message — `GroundingError` class is
   * not yet introduced in the codebase; existing executors also use Error):
   * - Missing `targetProperty` / `appendExpression` on the grounding definition.
   * - `appendExpression` names an `$input.<key>` / `$input` / `$value` the caller
   *   did not supply (ems__Bug 3abb3977) — refused before the file is read, in
   *   the wording `property_set` uses; it used to be written as its own text.
   * - `$target.<prop>` resolved to undefined / null / array.
   * - `appendExpression` RESOLVES to an empty string (#4429). The guard above
   *   rejects an ABSENT expression and says nothing about one that resolves to
   *   nothing; an empty resolution would add a list element the author never
   *   named, and the Set-based dedup would then make it idempotent — surviving
   *   every re-run and reading as deliberate. ⚠ Same narrow cost the sibling
   *   `property_replace` guard carries: `$targetFolder` legitimately resolves to
   *   "" for an asset at the vault root, so such a grounding is refused too. No
   *   authored grounding uses `$targetFolder` as a VALUE expression (measured on
   *   `packages/exoas-exocmd`, 2026-10-02), and `property_delete` covers
   *   intentional removal, so refusing loudly is the safer trade.
   */
  private async executePropertyAppend(
    grounding: GroundingDefinition,
    targetIRI: string,
    filePath: string,
    userInput?: UserInput,
  ): Promise<ExecutionResult> {
    if (!grounding.targetProperty) {
      return {
        success: false,
        error: "property_append requires targetProperty",
      };
    }
    // RFC 918a2b65 Phase 4 — typed `appendExpression` only; legacy
    // `targetValue` path removed after vault migration completed.
    if (grounding.appendExpression === undefined) {
      return {
        success: false,
        error: "property_append requires appendExpression",
      };
    }
    // ems__Bug 3abb3977 — an expression naming an input that was not supplied
    // (`$input.class` called with `--input '{"value":…}'`) used to be written
    // as its own TEXT: `- "$input.class"`, at rc 0. Refused before the file is
    // read, with the wording `property_set` uses for the same mistake.
    const missingAppendInput = missingInputHint(
      grounding.appendExpression,
      userInput,
    );
    if (missingAppendInput !== null) {
      return {
        success: false,
        error: missingInputError(missingAppendInput, grounding.type),
      };
    }

    const content = await this.readTargetForMutation(filePath);
    const targetFrontmatter =
      this.frontmatterService.parseObject(content) ?? {};

    const resolvedValue = this.substituteVariables(
      grounding.appendExpression,
      targetIRI,
      userInput,
      targetFrontmatter,
    );

    const existingRaw = targetFrontmatter[grounding.targetProperty];
    // A scalar becomes the list's first item. A BLOCK scalar's body is
    // re-indented for that position (issue #4379): verbatim, it would sit at
    // the indentation of its own `- ` and the whole frontmatter would stop
    // parsing.
    const existing: string[] = Array.isArray(existingRaw)
      ? existingRaw
      : existingRaw !== undefined
        ? [blockScalarAsSequenceItem(String(existingRaw))]
        : [];

    // The value to append is the string VALUE. `$target.<prop>` already
    // arrives decoded; a `$input.*` value is a USER value, not YAML text, and
    // is treated exactly as `property_set` treats its substituted value:
    // only a COMPLETE double-quoted scalar (the pre-wrapped `"[[uid]]"` the
    // CLI / ReferencePicker commit) is unwrapped, everything else — including
    // a single-quoted `'Foo'` — is the literal value (PR #4250 review LOW:
    // decoding both here while the label step quotes `'Foo'` as a string
    // would make alias ≠ label). `existing` holds the RAW list items as they
    // sit on disk (`parseObject` is textual), so the Set-based dedup compares
    // DECODED forms: a stored `"Say \"hi\""` is the same alias as the plain
    // `Say "hi"`.
    //
    // Issue #4603 — and a bare uid for a property whose declared range is a
    // class becomes the link it stands for (`declaredListItemReader`). Done where
    // the value is produced, so the empty-value guard, the dedup and the write
    // below all see ONE form: the dedup then recognises the link already on
    // disk instead of writing the same class twice.
    const asListItem = this.declaredListItemReader(grounding.targetProperty);
    const plain = await asListItem(
      isCompleteDoubleQuotedScalar(resolvedValue)
        ? decodeYamlQuotedScalar(resolvedValue)
        : resolvedValue,
    );

    // #4429 — the `=== undefined` guard above rejects an ABSENT appendExpression
    // and says nothing about one that RESOLVES to nothing. Appending "" adds a
    // list element the author never named, and the Set-based dedup below makes
    // that element IDEMPOTENT: it survives every re-run and reads as deliberate.
    // Mirrors the refusal `executePropertyReplace` grew for the same root cause
    // (#4314 / PR #4428), including its placement — AFTER resolution, BEFORE the
    // list is touched.
    //
    // The predicate is on the DECODED value, not the raw resolution, because
    // this method's identity for a list item IS its decoded form (the dedup
    // below compares `decodeYamlSequenceItem` outputs). So a stored `- ""` and
    // an `appendExpression` of `'""'` are the same empty item, and both are
    // refused by one check.
    //
    // ⚠ Known narrow cost, same as the replace guard: `$targetFolder`
    // legitimately resolves to "" for an asset at the vault root. Measured on
    // the authored corpus (`packages/exoas-exocmd`, 2026-10-02): `$targetFolder`
    // appears only as `exocmd__Grounding_targetFolder` — never as a VALUE
    // expression — so no authored grounding is refused by this, and
    // `property_delete` covers intentional removal.
    if (plain === "") {
      return {
        success: false,
        error:
          `property_append: appendExpression for ${grounding.targetProperty} resolved to an ` +
          `empty value — refusing rather than appending an empty list element. To drop the ` +
          `property use property_delete (or the remove-property CLI verb).`,
      };
    }

    const seen = new Set(
      existing.map((item) => listItemIdentity(decodeYamlSequenceItem(item))),
    );
    let merged: string[];
    if (seen.has(listItemIdentity(plain))) {
      merged = existing;
    } else {
      // Ticket 4f226028 — ONE writer for label and aliases. `updateProperty`
      // emits list items verbatim (no `quoteScalars` on that path), so the
      // item must be a complete, correctly ESCAPED double-quoted scalar here.
      // `quoteYamlString` is the same escaper `property_set` / the create path
      // use (`serializeYamlScalar`); the previous hand-built `"${value}"`
      // wrap left an interior `"` / `\` unescaped, which made the whole
      // frontmatter unparseable (req 27fbe40b: `requirements-trace` red on
      // every PR). Always-quoted keeps the on-disk alias shape (`- "Foo"`).
      merged = [...existing, quoteYamlString(plain)];
    }

    const updated = this.stampUpdatedAt(
      content,
      this.frontmatterService.updateProperty(
        content,
        grounding.targetProperty,
        merged,
      ),
      grounding.targetProperty,
    );
    await this.fileWriter.updateFile(filePath, updated);

    return { success: true };
  }

  /**
   * `property_replace` — swap EXACTLY ONE value of an array-typed frontmatter
   * property, leaving its co-values and their order untouched.
   * Requirement `02de55a4-0a07-4347-b434-bb4a48eb0163` (issue #4308).
   *
   * Reads:
   * - `grounding.targetProperty` — the array property to edit.
   * - `grounding.replaceFromExpression` — the value to find (substituted).
   * - `grounding.replaceToExpression` — the value to put in its place.
   *
   * Refuses (leaving the file byte-identical) when:
   * - any of the three is missing;
   * - the on-disk value is not a LIST — for a scalar, "replace one element" is
   *   identical to `property_set`, and silently turning `prop: X` into
   *   `prop:\n  - Y` would change the YAML shape as a side effect;
   * - `from` is not among the current values. ⛔ This refusal is load-bearing:
   *   without it the type degenerates into `property_append` on every miss and
   *   silently produces the contradictory two-value state it exists to prevent.
   * - `from` or `to` RESOLVES to an empty string (#4314). The three guards above
   *   reject an ABSENT expression and say nothing about one that resolves to
   *   nothing: an empty `from` matches any empty list element and would rewrite
   *   an element the author never named, an empty `to` would write one.
   *   ⚠ Known narrow cost: `$targetFolder` legitimately resolves to "" for an
   *   asset at the vault root, so such a grounding is refused too. No authored
   *   grounding uses that combination today, and `property_delete` covers
   *   intentional removal, so refusing loudly is the safer trade.
   * - `from` and `to` resolve to the SAME value (#4432). Such a request can only
   *   be a no-op — the element is rewritten with itself — and a success would be
   *   indistinguishable from a real replacement, because the CLI prints the
   *   command's vault-authored `exocmd__Command_successMessage` on any
   *   `success: true`. It is checked AFTER the `from`-not-present guard, so a
   *   degenerate pair that is also absent still hears the more diagnostic
   *   "is not a value of".
   *
   * Comparison is on DECODED forms (as in `executePropertyAppend`): `existing`
   * holds the raw on-disk items, so a stored `"Say \"hi\""` matches a plain
   * `Say "hi"`. The `from` lookup and the "`to` already present" check go
   * through {@link listItemIdentity}: a wikilink is matched by its link target,
   * so `[[<uid>|ems__Task]]` and `[[<uid>]]` find each other (ems__Bug
   * 530f895d). The `from` lookup prefers the item spelled exactly like `from`.
   * The `from === to` refusal stays byte-based (see there); a `from` found by
   * identity whose stored item already equals `to` is refused as the same
   * no-op. When `to` is written, it is written exactly as passed; when it is
   * already present, the stored form is kept.
   *
   * Issue #4603 — one exception to "as passed": for a property whose declared
   * range is a class, a bare canonical uid is read as the link it stands for
   * (`declaredListItemReader`). `to` is compared and written in that form; a
   * bare `from` also names the stored link, but only through its identity key —
   * the exact lookup still compares `from` as passed, so a stored BARE uid is
   * found first and `from` = `to` = that uid repairs it into the link. A bare
   * `from` and a `to` that name ONE link whose stored form is another (an
   * aliased link) are refused like the byte-identical pair is: the stored form
   * has to be passed as `from` to be rewritten.
   *
   * ems__Bug 3abb3977 — an expression naming an `$input.<key>` / `$input` /
   * `$value` the caller did not supply is refused before the file is read.
   */
  private async executePropertyReplace(
    grounding: GroundingDefinition,
    targetIRI: string,
    filePath: string,
    userInput?: UserInput,
  ): Promise<ExecutionResult> {
    if (!grounding.targetProperty) {
      return {
        success: false,
        error: "property_replace requires targetProperty",
      };
    }
    if (grounding.replaceFromExpression === undefined) {
      return {
        success: false,
        error: "property_replace requires replaceFromExpression",
      };
    }
    if (grounding.replaceToExpression === undefined) {
      return {
        success: false,
        error: "property_replace requires replaceToExpression",
      };
    }
    // ems__Bug 3abb3977 — the same refusal `property_append` gives: an
    // expression naming an input that was not supplied would otherwise be
    // matched, or written, as its own text (`$input.to`). Asked through
    // `replaceInputTemplate`, the text the `--dry-run` pre-flight reads, so the
    // two name the same missing key.
    const missingReplaceInput = missingInputHint(
      replaceInputTemplate(grounding) ?? "",
      userInput,
    );
    if (missingReplaceInput !== null) {
      return {
        success: false,
        error: missingInputError(missingReplaceInput, grounding.type),
      };
    }

    const content = await this.readTargetForMutation(filePath);
    const targetFrontmatter =
      this.frontmatterService.parseObject(content) ?? {};

    const existingRaw = targetFrontmatter[grounding.targetProperty];
    if (!Array.isArray(existingRaw)) {
      return {
        success: false,
        error:
          `property_replace: <${grounding.targetProperty}> is not a list on this asset ` +
          `(replacing one element of a scalar is identical to property_set — use that instead)`,
      };
    }
    const existing: string[] = existingRaw;

    const plainOf = (expression: string): string => {
      const resolved = this.substituteVariables(
        expression,
        targetIRI,
        userInput,
        targetFrontmatter,
      );
      return isCompleteDoubleQuotedScalar(resolved)
        ? decodeYamlQuotedScalar(resolved)
        : resolved;
    };

    const asListItem = this.declaredListItemReader(grounding.targetProperty);
    const fromPlain = plainOf(grounding.replaceFromExpression);
    // Issue #4603 — the value WRITTEN follows the property's declared range: a
    // bare uid for a class-ranged property becomes the link it stands for
    // (`declaredListItemReader`). Every comparison below sees that final form,
    // so `from` = `to` = one bare uid repairs a stored bare uid into a link
    // rather than being refused as a no-op.
    const toPlain = await asListItem(plainOf(grounding.replaceToExpression));

    // #4314 secondary item — the three guards above reject an ABSENT expression
    // but not one that RESOLVES to nothing. An empty `from` then matches any
    // empty list element (`- ""`, or a bare `- ` whose capture trims to ""), so
    // a substitution that silently produced nothing would rewrite an unrelated
    // element; an empty `to` would write one. Refusing keeps this method's four
    // guards consistent: it never guesses which element the author meant.
    if (fromPlain === "" || toPlain === "") {
      return {
        success: false,
        error:
          `property_replace: ${fromPlain === "" ? "replaceFromExpression" : "replaceToExpression"} ` +
          `resolved to an empty value — refusing rather than matching an empty list element`,
      };
    }

    // Issue #4603 — `from` given as a bare uid of a class-ranged property also
    // names the LINK to that asset. Only the identity key takes that reading:
    // the exact lookup below still compares `fromPlain` itself, so a stored
    // bare uid (the damage this issue describes) is found first and can be
    // repaired. For any other value the key is what it always was.
    const fromItem = await asListItem(fromPlain);
    const fromKey = listItemIdentity(fromItem);
    const toKey = listItemIdentity(toPlain);
    // The item NAMED by `from` wins over another form of the same link target:
    // with `[[<uid>|ems__Task]]` and `[[<uid>]]` both on disk, `from` =
    // `[[<uid>]]` replaces that exact item, as it did before identity
    // comparison existed (ems__Bug 530f895d).
    const fromExact = existing.findIndex(
      (item) => decodeYamlSequenceItem(item) === fromPlain,
    );
    const fromIndex =
      fromExact !== -1
        ? fromExact
        : existing.findIndex(
            (item) =>
              listItemIdentity(decodeYamlSequenceItem(item)) === fromKey,
          );
    if (fromIndex === -1) {
      return {
        success: false,
        error:
          `property_replace: "${fromPlain}" is not a value of ` +
          `<${grounding.targetProperty}> on this asset — refusing rather than appending`,
      };
    }

    // #4432 — `from === to` can only be a no-op: the map branch below rewrites
    // the element with itself, `updateProperty` emits the same list, and the
    // file comes back byte-identical (measured: same `shasum`, `updatedAt` not
    // stamped). Reporting that as a replacement is a signature not derived from
    // the mechanism — the command prints its vault-authored
    // `exocmd__Command_successMessage` regardless of whether anything changed,
    // so "done" and "not done" render identically.
    //
    // This is not hypothetical: removing ONE class from a multi-value
    // `exo__Instance_class` is expressed as a replace onto a value already in
    // the list (set semantics collapse it), so someone trying to drop the LAST
    // remaining class naturally writes `from === to`, reads the green line and
    // believes the class is gone (#4302).
    //
    // ⛤ Placed AFTER the absent-value guard on purpose (review of #4433): when
    // `from === to` AND the value is not in the list at all, "is not a value of"
    // is the more diagnostic of the two true statements — a template or composite
    // whose two expressions collapsed onto the same WRONG value should hear that
    // the value was never there, not merely that the request was degenerate.
    //
    // Refusing is safe here: a sweep of `~/.claude/bin`, `~/dotfiles/scripts`
    // and this repo found no caller relying on an idempotent `from === to`.
    //
    // ⛔ ems__Bug 530f895d: this refusal stays a BYTE comparison, not a
    // `listItemIdentity` one. `from` and `to` that are two forms of ONE link
    // target (`[[<uid>|ems__Task]]` → `[[<uid>]]`) are a real change whenever
    // the STORED item differs from `to` (the guard below covers the case where
    // it does not): the file changes, and so can the graph —
    // `NoteToRDFConverter.valueToClassURI` reads the alias BEFORE the link
    // target (#2742), so rewriting a wrong alias re-types the asset. Refusing it
    // would block that repair, which worked before this fix (review of PR #4563).
    const fromStored = decodeYamlSequenceItem(existing[fromIndex]);
    if (fromPlain === toPlain) {
      return {
        success: false,
        error:
          fromStored === fromPlain
            ? `property_replace: replaceFromExpression and replaceToExpression both ` +
              `resolved to "${fromPlain}" — this can only leave <${grounding.targetProperty}> ` +
              `unchanged, and reporting a no-op as a replacement would hide that`
            : `property_replace: replaceFromExpression and replaceToExpression both ` +
              `resolved to "${fromPlain}", which matches the stored "${fromStored}" of ` +
              `<${grounding.targetProperty}> only by link target — to rewrite the stored ` +
              `form, pass it as replaceFromExpression`,
      };
    }

    // ems__Bug 530f895d (review rounds 2–3 of PR #4563) — the #4432 class
    // reached through the identity lookup: `from` matched a stored item by link
    // target, and that stored item already IS `to`, so the request asks to put
    // back what is already there. Without this guard the command would still
    // report a replacement: the map branch rewrites the item with itself (or
    // merely re-quotes it), or the idempotent branch collapses the list onto a
    // form the caller did not name. With an exact `from` match
    // `fromStored === fromPlain`, so this fires only on the identity fallback —
    // inputs main refused as "is not a value of".
    if (fromStored === toPlain) {
      return {
        success: false,
        error:
          `property_replace: "${fromPlain}" matched the stored value "${fromStored}" ` +
          `of <${grounding.targetProperty}> by link target, and that stored value ` +
          `already equals replaceToExpression — there is nothing to replace; to ` +
          `rewrite another form of that link target, pass it as replaceFromExpression`,
      };
    }

    // Issue #4603 (review of PR #4653) — the ems__Bug 530f895d refusal, reached
    // through a BARE `from`. Reading a bare uid as its link makes `from` = U
    // and `to` = U (or `[[U]]`) the pair `[[U]]` / `[[U]]`, which that fix
    // refuses when the stored item is another form of the link: rewriting an
    // aliased link re-types the asset (the converter reads the alias first), so
    // the stored form has to be NAMED as `from`. The byte comparison above does
    // not see this pair — `from` is still the bare uid there. An exact match
    // (`fromStored === fromPlain`) is the stored bare uid being repaired, and
    // is let through.
    //
    // `fromItem === toPlain` can only hold for a bare `from` that was read as a
    // link: for any other `from` it means `fromPlain === toPlain`, refused
    // above. The wording does not say "only by link target", unlike the
    // refusal above: a bare `from` is looked up as itself and then by link
    // target, so with BOTH forms of the link stored (`[[U|alias]]` before
    // `[[U]]`) it is the first of them that is met here, although the plain
    // link is stored too.
    if (fromItem === toPlain && fromStored !== fromPlain) {
      return {
        success: false,
        error:
          `property_replace: replaceFromExpression "${fromPlain}" and ` +
          `replaceToExpression both name "${toPlain}", and the stored ` +
          `"${fromStored}" of <${grounding.targetProperty}> is another form of ` +
          `that link — to rewrite a stored form, pass it as replaceFromExpression`,
      };
    }

    // Idempotence: when `to` is ALREADY present elsewhere in the list — in any
    // form of its link target — drop the `from` item instead of writing a
    // duplicate. Excluding `fromIndex` is load-bearing: rewriting one target's
    // alias would otherwise find `from` itself as "`to` already present" and
    // delete the value.
    const toIndexElsewhere = existing.findIndex(
      (item, i) =>
        i !== fromIndex &&
        listItemIdentity(decodeYamlSequenceItem(item)) === toKey,
    );
    const merged =
      toIndexElsewhere === -1
        ? existing.map((item, i) =>
            i === fromIndex ? quoteYamlString(toPlain) : item,
          )
        : existing.filter((_, i) => i !== fromIndex);

    const updated = this.stampUpdatedAt(
      content,
      this.frontmatterService.updateProperty(
        content,
        grounding.targetProperty,
        merged,
      ),
      grounding.targetProperty,
    );
    await this.fileWriter.updateFile(filePath, updated);

    return { success: true };
  }

  /**
   * Increment an integer frontmatter property by `incrementBy` (default 1).
   * Issue #3134 — declarative replacement for `service_call` /
   * `incrementVotes` (Homoiconicity Invariant Q1).
   *
   * Behaviour:
   * - Missing property → write `incrementBy` (treats current as 0).
   * - Existing int → write `current + incrementBy` (preserves YAML int).
   * - Negative delta supported.
   * - YAML-quoted string ("5") is also accepted and coerced to int per
   *   ontology range — output is always emitted as bare int.
   *
   * Errors (returned as { success: false, error }):
   * - Missing `targetProperty` on grounding.
   * - Current value not parseable as integer (e.g. "abc" or "1.5").
   */
  private async executePropertyIncrement(
    grounding: GroundingDefinition,
    filePath: string,
  ): Promise<ExecutionResult> {
    if (!grounding.targetProperty) {
      return {
        success: false,
        error: "property_increment requires targetProperty",
      };
    }

    const delta = grounding.incrementBy ?? 1;
    if (!Number.isFinite(delta) || !Number.isInteger(delta)) {
      return {
        success: false,
        error: `property_increment: incrementBy must be an integer (got ${String(grounding.incrementBy)})`,
      };
    }

    const content = await this.readTargetForMutation(filePath);
    const fm = this.frontmatterService.parseObject(content) ?? {};
    const raw = fm[grounding.targetProperty];

    let current: number;
    if (raw === undefined || raw === null || raw === "") {
      current = 0;
    } else if (Array.isArray(raw)) {
      return {
        success: false,
        error: `property_increment: targetProperty "${grounding.targetProperty}" is an array, expected integer`,
      };
    } else {
      // Strip optional YAML quotes (FrontmatterService.parseObject preserves
      // them for string values). Then require strict integer literal.
      const unquoted = String(raw).replace(/^["'](.*)["']$/, "$1").trim();
      if (!/^-?\d+$/.test(unquoted)) {
        return {
          success: false,
          error: `property_increment: targetProperty "${grounding.targetProperty}" current value "${String(raw)}" is not a valid integer`,
        };
      }
      current = Number.parseInt(unquoted, 10);
    }

    const next = current + delta;
    const updated = this.stampUpdatedAt(
      content,
      this.frontmatterService.updateProperty(
        content,
        grounding.targetProperty,
        next,
      ),
      grounding.targetProperty,
    );
    await this.fileWriter.updateFile(filePath, updated);
    return { success: true };
  }

  /**
   * Shift a datetime frontmatter property by an ISO-8601 duration literal.
   * Issue #3134 — declarative replacement for `service_call` / `shiftDay`
   * (Homoiconicity Invariant Q1).
   *
   * Accepts xsd:dayTimeDuration (`P1D`, `-PT2H`, `P1DT12H`) and
   * xsd:yearMonthDuration (`P1M`, `P1Y2M`) shapes. Day-time durations are
   * applied via Date arithmetic (`new Date(getTime() + ms)`); year-month
   * durations use `setMonth(getMonth() + months)`, inheriting JS Date's
   * month-end normalization (Jan 31 + P1M → Mar 03 in non-leap years; see
   * tests for the documented behaviour).
   *
   * Output is formatted via DateFormatter.toLocalTimestamp — no TZ suffix —
   * matching the canonical effort-timestamp shape (RFC-009 +
   * BehavioralRule [[609e78ed-56aa-4697-8d9c-af9efde32c10]]).
   *
   * Errors (returned as { success: false, error }):
   * - Missing `targetProperty` or `shiftDelta` on grounding.
   * - Current value undefined or not parseable as a datetime.
   * - shiftDelta is not a valid ISO-8601 duration literal.
   */
  private async executePropertyShift(
    grounding: GroundingDefinition,
    filePath: string,
  ): Promise<ExecutionResult> {
    if (!grounding.targetProperty) {
      return {
        success: false,
        error: "property_shift requires targetProperty",
      };
    }
    if (!grounding.shiftDelta) {
      return {
        success: false,
        error: "property_shift requires shiftDelta (ISO-8601 duration literal)",
      };
    }

    const content = await this.readTargetForMutation(filePath);
    const fm = this.frontmatterService.parseObject(content) ?? {};
    const raw = fm[grounding.targetProperty];

    if (raw === undefined || raw === null || raw === "") {
      return {
        success: false,
        error: `property_shift: targetProperty "${grounding.targetProperty}" is not set on target asset`,
      };
    }
    if (Array.isArray(raw)) {
      return {
        success: false,
        error: `property_shift: targetProperty "${grounding.targetProperty}" is an array, expected single datetime`,
      };
    }

    const currentStr = String(raw).replace(/^["'](.*)["']$/, "$1").trim();
    const currentDate = new Date(currentStr);
    if (Number.isNaN(currentDate.getTime())) {
      return {
        success: false,
        error: `property_shift: current value "${currentStr}" is not a valid datetime`,
      };
    }

    // Parse duration — auto-detect day-time vs year-month shape.
    let shifted: Date;
    try {
      shifted = GroundingExecutor.applyIsoDuration(currentDate, grounding.shiftDelta);
    } catch (error) {
      return {
        success: false,
        error: `property_shift: invalid shiftDelta "${grounding.shiftDelta}": ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const nextTimestamp = DateFormatter.toLocalTimestamp(shifted);
    const updated = this.stampUpdatedAt(
      content,
      this.frontmatterService.updateProperty(
        content,
        grounding.targetProperty,
        nextTimestamp,
      ),
      grounding.targetProperty,
    );
    await this.fileWriter.updateFile(filePath, updated);
    return { success: true };
  }

  /**
   * RFC 36347daf Phase 2 — workflow_transition dispatcher.
   *
   * Reads target asset frontmatter → resolves asset class + current status →
   * resolves Workflow via injected WorkflowResolver → finds matching
   * WorkflowTransition (from=current, isRollback=direction match) → applies
   * status mutation (frontmatter write) → executes postActions sequentially
   * via injected GroundingLoader.
   *
   * Fails loud when dependencies are absent (test/CLI without store wiring)
   * rather than silently no-op'ing — clearer signal for missing DI plumbing.
   */
  private async executeWorkflowTransition(
    grounding: GroundingDefinition,
    targetIRI: string,
    filePath: string,
    userInput?: UserInput,
    /** req c0122d7f — see {@link execute}'s `createdInstancePath`. */
    createdInstancePath?: string,
  ): Promise<ExecutionResult> {
    if (!this.workflowResolver) {
      return {
        success: false,
        error:
          "workflow_transition requires WorkflowResolver injection (options.workflowResolver). Wire the plugin/CLI before using this grounding type.",
      };
    }

    // 1. Read target frontmatter.
    const content = await this.readTargetForMutation(filePath);
    const fm = this.frontmatterService.parseObject(content) ?? {};

    // 2. Resolve the asset's class references (any class — UID-canon, alias, or
    //    label form; `exo__Instance_class` may be multi-valued). Only a missing
    //    `exo__Instance_class` is a hard stop here; the classes need NOT be
    //    built-in workflow classes — that is decided data-drivenly below.
    const classRefs = this.resolveClassRefsFromFrontmatter(fm);
    if (classRefs.length === 0) {
      return {
        success: false,
        notApplicable: true,
        error:
          "workflow_transition: target asset has no exo__Instance_class — status transitions are not available for it.",
      };
    }

    // 3. Resolve the workflow for this asset's class. Data-driven: a per-asset
    //    `ems__Effort_workflow` override, a per-class `ems__Workflow` ABox, or a
    //    built-in Task/Project/Meeting default — in that order. A `null` return
    //    means the class has NO applicable status workflow (e.g. `ems__Action`'s
    //    own one-shot lifecycle, or any class without a declared workflow). That
    //    is a benign no-op, NOT a crash — generic status buttons that happen to
    //    render on such a class degrade gracefully instead of failing loud.
    let subjectIRI: IRI;
    try {
      subjectIRI = new IRI(targetIRI);
    } catch (error) {
      return {
        success: false,
        error: `workflow_transition: invalid targetIRI "${targetIRI}" — ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const workflow = await this.workflowResolver.resolveForAssetOrNull(
      subjectIRI,
      classRefs,
    );
    if (!workflow) {
      return {
        success: false,
        notApplicable: true,
        error:
          "workflow_transition: this asset's class has no status workflow — status transitions are not available for it.",
      };
    }

    // 4. Resolve current status from ems__Effort_status.
    const currentStatus = this.resolveStatusFromFrontmatter(fm);
    if (!currentStatus) {
      return {
        success: false,
        error:
          "workflow_transition: target asset has no parseable ems__Effort_status value (need wikilink to an ems__EffortStatus* asset).",
      };
    }

    // 5. Find matching transition.
    const direction: "forward" | "rollback" = grounding.direction ?? "forward";
    const isRollback = direction === "rollback";
    const transition = workflow.transitions.find(
      (t) => t.from === currentStatus && t.isRollback === isRollback,
    );
    if (!transition) {
      return {
        success: false,
        error: `workflow_transition: no ${direction} transition from "${currentStatus}" defined in workflow "${workflow.name}" (target class: ${workflow.targetClass}).`,
      };
    }

    // 6. Apply status mutation via existing property_set semantics. Synthesize
    //    a minimal pseudo-grounding so we reuse executePropertySet's wikilink
    //    wrapping + write pipeline. targetValueRef is the destination status
    //    UID (UUID-canon form for vault TBox).
    const toStatusUid = STATUS_UID_BY_ENUM[transition.to as EffortStatus];
    if (!toStatusUid) {
      return {
        success: false,
        error: `workflow_transition: no UID mapping for destination status "${transition.to}" (transition target unreachable).`,
      };
    }
    const statusMutation: GroundingDefinition = {
      id: `${grounding.id}.statusMutation`,
      label: `workflow_transition: ${transition.from} → ${transition.to}`,
      type: GroundingType.PROPERTY_SET,
      targetProperty: "ems__Effort_status",
      targetValueRef: toStatusUid,
    };
    const mutationResult = await this.executePropertySet(
      statusMutation,
      targetIRI,
      filePath,
      userInput,
    );
    if (!mutationResult.success) {
      return {
        success: false,
        error: `workflow_transition: status mutation failed — ${mutationResult.error}`,
      };
    }

    // 7. Execute postActions sequentially. Each action UID is loaded via the
    //    injected GroundingLoader (plugin/CLI wires `commandResolver.loadGroundingByUid`).
    //    Failure mode is INTENTIONALLY WEAKER than executeComposite: this
    //    dispatcher does NOT snapshot the original file content before the
    //    status mutation in step 6, so a postAction failure leaves the asset
    //    in a partially-mutated state (status advanced, but a postAction's
    //    side-effect missing — e.g., Doing→Done with status=Done but no
    //    endTimestamp). Phase 2 accepts this trade-off because (a) postActions
    //    are forgiving timestamp set/delete primitives (idempotent re-run
    //    recovers state), and (b) snapshotting+rollback would require
    //    cross-file coordination since postActions may write to multiple
    //    properties. If stricter atomicity is needed for future grounding
    //    types layered on workflow_transition, add a snapshot/rollback
    //    wrapper analogous to executeComposite's lines 432-469.
    const postActions = transition.postActions ?? [];
    const loader = this.groundingLoader;
    if (postActions.length > 0 && loader === undefined) {
      return {
        success: false,
        error:
          "workflow_transition: transition has postActions but no GroundingLoader injected (options.groundingLoader). Wire commandResolver.loadGroundingByUid in plugin/CLI.",
      };
    }
    for (const actionUid of postActions) {
      if (loader === undefined) break; // unreachable — guarded above
      const action = await loader(actionUid);
      if (!action) {
        return {
          success: false,
          error: `workflow_transition: postAction grounding UID "${actionUid}" could not be loaded (asset missing or invalid Grounding shape).`,
        };
      }
      const actionResult = await this.execute(
        action,
        targetIRI,
        filePath,
        userInput,
        // req c0122d7f — FIFTH signature on the thread. A postAction of a
        // workflow_transition inside a composite must see what an earlier step
        // created, exactly like a direct step does; without this it would
        // silently skip the PropertyDefault entry.
        createdInstancePath,
      );
      if (!actionResult.success) {
        return {
          success: false,
          error: `workflow_transition: postAction "${action.label}" (UID ${actionUid}) failed — ${actionResult.error}`,
        };
      }
    }

    return { success: true };
  }

  /**
   * RFC 36347daf Phase 2 (generalised) — extract ALL `exo__Instance_class`
   * references from frontmatter as raw class ref strings for the data-driven
   * {@link WorkflowResolverPort.resolveForAssetOrNull}. Handles string and array
   * shapes and wikilink-form values; returns each inner ref WITHOUT the `[[ ]]`
   * wrapping (`"<uid>"`, `"<uid>|label"`, or `"label"`) — the resolver
   * normalises and maps them. Unlike the previous implementation this is NOT
   * limited to a hardcoded set of classes, and it returns EVERY ref (not just
   * the first) so a multi-valued `exo__Instance_class` still resolves when a
   * workflow-bearing class is not listed first. Empty array when
   * `exo__Instance_class` is absent or carries no usable value.
   */
  private resolveClassRefsFromFrontmatter(
    fm: Record<string, unknown>,
  ): string[] {
    const raw = fm["exo__Instance_class"];
    if (raw === undefined || raw === null) return [];
    const values = Array.isArray(raw) ? raw : [raw];
    const refs: string[] = [];
    for (const v of values) {
      if (typeof v !== "string") continue;
      // Strip wikilink wrapping `"[[...|label]]"` or `"[[label]]"`.
      const inside = v
        .replace(/^\s*"?\[\[/, "")
        .replace(/\]\]"?\s*$/, "")
        .trim();
      if (inside.length > 0) refs.push(inside);
    }
    return refs;
  }

  /**
   * RFC 36347daf Phase 2 — extract current EffortStatus from frontmatter
   * `ems__Effort_status`. Accepts wikilink-form (`"[[<UID>]]"` or
   * `"[[<UID>|ems__EffortStatusDoing]]"` or `"[[ems__EffortStatusDoing]]"`)
   * and resolves to the symbolic EffortStatus enum value (which is what
   * WorkflowTransition.from comparison expects).
   *
   * ⛤ THIRD of three readers of the same `ems__Effort_status` vocabulary. They disagree on edge
   * shapes, so a change to the status forms has to visit all three (multi-parser-predicate-
   * migration): this one is UID-table based and rejects a multi-element list loudly.
   *
   * @see resolveStatusLabel in domain/display-name/hostFunctions — vault-lookup based
   * @see getStatusLabel in PropertySchemas (obsidian-plugin) — for the property editor
   */
  private resolveStatusFromFrontmatter(
    fm: Record<string, unknown>,
  ): string | null {
    // ⛤ Delegated to the ONE normaliser (issue #4056). Two behaviours are
    // preserved verbatim: a multi-element list still yields null (a transition
    // that guessed a first status would silently contradict the UI), and an
    // unknown value still yields null, which the caller reports loudly.
    //
    // ⚠ ONE behaviour changes DELIBERATELY: `[[ems__EffortStatusDone <uuid>]]`
    // — the space-form some transitions leave behind — used to be REJECTED here
    // while both sibling readers handled it. Refusing a legal shape was the
    // defect; a transition on such an asset now proceeds instead of erroring.
    return normalizeEffortStatus(fm["ems__Effort_status"]);
  }

  /**
   * Apply an ISO-8601 duration to a Date. Auto-detects xsd:yearMonthDuration
   * (PnY[mM] / Pn M — no T component, no day) vs xsd:dayTimeDuration (PnDTnH…)
   * by checking for a `T` separator or a day/time component. Throws on
   * unparseable literals (delegated to DateTimeParsing helpers).
   *
   * For year-month durations: uses JS `setMonth` semantics (Jan 31 + P1M
   * overflows into March in non-leap years — documented behaviour, matches
   * Date.prototype.setMonth contract; no leap-year compensation invented).
   */
  private static applyIsoDuration(date: Date, literal: string): Date {
    const trimmed = literal.trim();
    // Heuristic: a year-month duration is P[-]?nY[mM] or P[-]?nM with no T.
    // A day-time duration has a D component or a T separator.
    const isYearMonth = /^-?P(\d+Y)(\d+M)?$|^-?P\d+M$/.test(trimmed);
    if (isYearMonth) {
      const months = DateTimeParsing.parseYearMonthDuration(trimmed);
      const result = new Date(date.getTime());
      result.setMonth(result.getMonth() + months);
      return result;
    }
    // Fallback: day-time duration (P1D, PT2H, -PT2H30M, P1DT12H, ...).
    const ms = DateTimeParsing.parseDayTimeDuration(trimmed);
    return new Date(date.getTime() + ms);
  }

  /**
   * Matches a bare UUID v4-shaped basename (the UID-canon filename convention,
   * 2026-05-17). Anchored — must be the *entire* basename, so a folder named
   * `<uuid>` embedded mid-path does not trip it.
   */
  private static readonly UUID_BASENAME_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /** req 0bb06beb — root prototype class the backlink gate walks toward. */
  private static readonly PROTOTYPE_CLASS_LABEL = "exo__Prototype";

  /**
   * req 0bb06beb — bound on the `exo__Class_superClass` walk. Real chains are
   * shallow (`ems__TaskPrototype` reaches `exo__Prototype` in one hop); the cap
   * plus the visited-set keeps a malformed or cyclic hierarchy from spinning.
   */
  private static readonly MAX_PROTOTYPE_CLASS_WALK_DEPTH = 6;

  /**
   * Derive a stable wikilink target (vault-relative path, no `.md` suffix) for
   * the back-link property write. Falls back to decoding the `obsidian://` URL
   * when no fs path is provided. Without this normalization the executor would
   * emit `[[obsidian://vault/.../<uid>.md]]` instead of an Obsidian-resolvable
   * link.
   *
   * Issue #3195 — strip-canon: when the target is a UUID-named file (the
   * UID-canon TBox/ABox convention, 2026-05-17), the link must be the BARE UID
   * (`[[<uid>]]`), not the full vault-relative path
   * (`[[assetspaces/shared-identities/<uid>]]`). Both forms resolve to the same
   * file at runtime, but the path-form violates the convention and leaks a
   * folder prefix into `exo__Asset_prototype` (and any other back-link this
   * helper feeds). Non-UUID basenames (e.g. whitelisted `pn__DailyNote`
   * `YYYY-MM-DD`, `period__Week` `YYYY-Www`) keep their path-form so Obsidian
   * still resolves them.
   */
  private static extractBacklinkTarget(targetIRI: string, targetFilePath: string): string {
    const path = GroundingExecutor.resolveTargetPath(targetIRI, targetFilePath);
    const basename = path.split("/").pop() ?? path;
    if (GroundingExecutor.UUID_BASENAME_RE.test(basename)) {
      return basename;
    }
    return path;
  }

  /**
   * Resolve the raw vault-relative path (no `.md` suffix, no leading slash) of
   * the back-link target, from either the fs path or the `obsidian://` IRI.
   * Split out from {@link extractBacklinkTarget} so the strip-canon gate has a
   * single exit point covering both the fs-path and IRI-fallback branches
   * (Issue #3195).
   */
  private static resolveTargetPath(targetIRI: string, targetFilePath: string): string {
    if (targetFilePath) {
      return targetFilePath.replace(/\.md$/i, "").replace(/^\/+/, "");
    }
    if (targetIRI) {
      const m = targetIRI.match(/^obsidian:\/\/vault\/(.+?)(?:\.md)?(?:\?|#|$)/i);
      if (m && m[1]) {
        try {
          return decodeURIComponent(m[1]);
        } catch {
          return m[1];
        }
      }
    }
    return targetIRI;
  }
}
