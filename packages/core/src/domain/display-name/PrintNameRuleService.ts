import type { VaultMetadataPort } from "./VaultMetadataPort";
import { resolvePreferenceList } from "./preferenceList";
import { unwrapLinkTarget } from "./linkTarget";
import {
  ownProperty,
  resolveKeyPath,
  type MetadataResolver,
} from "./keyPathResolver";
import { COMPOSED_SOURCE_MARKER } from "./DisplayNameTemplateEngine";

/**
 * A per-render VALUE-EQUALITY condition compiled from an exo__DisplayNameSpec's
 * exo__DisplayNameSpec_matchPath (→ frontmatter key) + exo__DisplayNameSpec_matchValue
 * (→ cleaned enum identity/-ies). A rule carrying a matcher is CONDITIONAL: it only
 * participates in class selection when the rendered instance's frontmatter value at
 * `matchKey` equals `matchValue` (evaluated per-render — the condition cannot be baked
 * into the compiled template because it depends on the concrete instance). v2
 * conditional-slice (RFC 92b91345, req ed4201d1).
 */
export interface ValueEqualityMatcher {
  kind: "value";
  /** Frontmatter key of the instance property the condition inspects (e.g. "ems__Effort_status"). */
  matchKey: string;
  /**
   * All identity forms of the ONE accepted value — its UID, its label, and any raw
   * wikilink form(s) — collected at compile time (dual-IRI equality). NOT a set of
   * distinct accepted values (v2 single-value slice; conjunctions/disjunctions are a
   * future exo__DisplayNameMatcher). A conditional rule matches when the instance value's
   * cleaned identity set intersects this set — so it matches whether the instance stores
   * the value as `[[<uid>]]`, `[[<uid>|label]]`, or the bare `[[<label>]]`.
   */
  matchValues: string[];
}

/**
 * A per-render COMPUTED / host-function condition compiled from an
 * exo__DisplayNameSpec's exo__DisplayNameSpec_matchHostFunction (→ the NAME of a
 * registered display-matcher host function). A rule carrying this matcher participates
 * only when the named host function returns true for the rendered instance — evaluated
 * per-render from (app, instance metadata), so it can resolve OTHER assets (a CROSS-ASSET
 * predicate) that a value-equality matcher on the instance's own frontmatter cannot
 * express. The first registered function is `isEffortBlocked`. v2 computed-slice
 * (RFC 92b91345, req d6cd2371).
 */
export interface HostFunctionMatcher {
  kind: "hostFunction";
  /** Name of a registered display-matcher host function, e.g. "isEffortBlocked". */
  hostFunction: string;
}

/**
 * A spec's per-render matcher. A spec MAY carry EITHER a value-equality matcher OR a
 * host-function matcher (v2 single-matcher slice — conjunctions/disjunctions are a
 * future exo__DisplayNameMatcher). When a spec declares both, value-equality takes
 * precedence (see compileDisplayNameSpecs).
 */
export type DisplayNameMatcher = ValueEqualityMatcher | HostFunctionMatcher;

/**
 * A registered display-matcher host function: a per-render, possibly CROSS-ASSET
 * predicate over (app, rendered-instance metadata). Seeded with isEffortBlocked. Kept
 * as an injected registry (composition-root seeding) so the engine stays free of any
 * concrete predicate — the plugin wires the real functions (see ExocortexPlugin).
 */
export type DisplayMatcherHostFunction<THost = unknown> = (
  host: THost,
  metadata: Record<string, unknown>,
) => boolean;
export type DisplayMatcherHostFunctionRegistry<THost = unknown> = Record<
  string,
  DisplayMatcherHostFunction<THost>
>;

export interface PrintNameRule {
  className: string;
  template: string;
  priority: number;
  sourceFile: string;
  /**
   * Present iff the spec declared a matcher — exo__DisplayNameSpec_matchPath + _matchValue
   * (value-equality) OR exo__DisplayNameSpec_matchHostFunction (host-function). Absent =
   * unconditional (v1 path).
   */
  matcher?: DisplayNameMatcher;
  /**
   * Present iff the spec declared `exo__DisplayNameSpec_separator` — the vault-declared string
   * joining this name's NON-EMPTY parts (a part rendering empty drops together with its adjacent
   * separator). Absent = the v1 `join("")` path, byte-identical (onto-RFC 0ba349ed, issue #4012).
   */
  separator?: string;
}

/**
 * A single participating spec exposed to the DisplayNameResolver for PREFIX COMPOSITION
 * (req 1a550210): its compiled template, its priority (the vault-declared compose-order field),
 * and the spec UID it came from (sourceFile) so the resolver can de-duplicate a spec that applies
 * to several of the note's classes. This is the multi-rule sibling of getTemplateForClass's single
 * `{ template, priority }` — the resolver composes a LIST of these instead of picking one.
 */
export interface ParticipatingRule {
  template: string;
  priority: number;
  sourceFile: string;
  /** The spec's vault-declared separator, if any — see PrintNameRule.separator. */
  separator?: string;
}


// --- exo__DisplayNameSpec (structured-RDF displayName specs, v1 thin) ---
// TBox: PMBOK project 47d57acf, onto-RFC 92b91345, req b4ee3caa. Match a spec/part
// asset's exo__Instance_class by BOTH its label and its UID (assets key either form).
const DISPLAY_NAME_SPEC_CLASS = "exo__DisplayNameSpec";
const DISPLAY_NAME_SPEC_CLASS_UID = "07eab746-0874-4676-9d98-dbaad1bc6fb8";
/**
 * `exo__PrintedPropertyValueSourceDisplayName` — the enum individual asking a part to print the
 * referenced asset's COMPOSED name rather than its label (req ff1482f2, issue #4303).
 *
 * ⛔ BOTH identity forms, because a vault authors an enum reference either way: `[[<uid>]]`,
 * `[[<uid>|<label>]]` and the bare label all name the same individual, and a reader that
 * understands only one of them is a SILENT non-match — the dual-IRI floor this codebase carries
 * (sparql-iri-form-pre-verify). Enum values are INDIVIDUALS here, per the founder decision of
 * 2026-08-30 (7554a587) and the exocmd__GroundingType precedent.
 */
const COMPOSED_VALUE_SOURCE_KEYS: ReadonlySet<string> = new Set<string>([
  "8bc662e3-2984-4845-9593-d37e0db9b7e3",
  "exo__PrintedPropertyValueSourceDisplayName",
]);

// ⛤ The compiled marker itself is IMPORTED from the engine that reads it back, not repeated
// here: the two halves of the round trip must not be able to drift apart (review of #4311).

const PRINTED_PROPERTY_CLASS = "exo__PrintedProperty";
const PRINTED_PROPERTY_CLASS_UID = "7d58de40-d941-4a66-88e2-13afc4fdc41d";
const PRINTED_LITERAL_CLASS = "exo__PrintedLiteral";
const PRINTED_LITERAL_CLASS_UID = "4d5437c9-788e-4a6d-9be0-4af3a84554f4";
// Base priority floor for compiled exo__DisplayNameSpec rules (a spec's own priority adds on top).
const DISPLAY_NAME_SPEC_BASE_PRIORITY = 1000;

interface RawDisplayNameSpec {
  uid: string;
  classKeys: string[]; // UID + label of appliesToClass (both indexed — #2110)
  priority: number;
  // Value-equality specialization (v2 slice — RFC 92b91345, req ed4201d1). Both present or both absent.
  matchKey?: string; // frontmatter key resolved from exo__DisplayNameSpec_matchPath
  matchValues?: string[]; // accepted identities (UID + label) from exo__DisplayNameSpec_matchValue
  // Host-function specialization (v2 slice — RFC 92b91345, req d6cd2371).
  hostFunction?: string; // registered host-function name from exo__DisplayNameSpec_matchHostFunction
  separator?: string; // verbatim exo__DisplayNameSpec_separator (issue #4012)
}

interface RawDisplayNamePart {
  specUid: string;
  order: number;
  propertyKey?: string; // frontmatter key for exo__PrintedProperty
  format?: string; // exo__PrintedProperty_format — value format applied before substitution
  /** exo__PrintedProperty_valueSource = …SourceDisplayName — print the target's COMPOSED name. */
  preferComposed?: boolean;
  literal?: string; // static text for exo__PrintedLiteral
}

/**
 * Trailing debounce for scheduleRefresh() — collapses a burst of metadataCache "changed"
 * events into ONE scanVault. Fixes the iPhone crash-loop: the "changed" handler used to call
 * refresh() (full O(N) vault walk) on EVERY file change with no debounce → O(K·N) storm during
 * a sync burst → iOS Jetsam. 300ms is imperceptible for displayName updates.
 */
const PRINT_NAME_RESCAN_DEBOUNCE_MS = 300;

export class PrintNameRuleService {
  private rules: Map<string, PrintNameRule[]> = new Map();
  private classHierarchy: Map<string, string[]> = new Map();
  private initialized = false;
  private scanDebounceTimer: ReturnType<typeof setTimeout> | number | null = null;

  /**
   * @param hostFunctions Registry of display-matcher host functions (name → predicate),
   *   consulted by a host-function matcher (req d6cd2371). Defaults to empty — a spec that
   *   names an unregistered function never participates (fail-closed). The plugin seeds it
   *   with isEffortBlocked (see ExocortexPlugin); v1/value-equality specs are unaffected.
   */
  /**
   * @param host Opaque value handed to every host-function predicate. The engine NEVER
   *   inspects it — it exists so a predicate can reach whatever its platform needs (the
   *   plugin passes Obsidian's `App`). Undefined under a host that registers no functions,
   *   which is the fail-closed default: an unregistered name never participates.
   */
  constructor(
    private readonly vault: VaultMetadataPort,
    private readonly hostFunctions: DisplayMatcherHostFunctionRegistry = {},
    private readonly host: unknown = undefined,
  ) {}

  initialize(): void {
    this.scanVault();
    this.initialized = true;
  }

  /**
   * Select the winning template for a class. Rules are priority-sorted; a CONDITIONAL
   * rule (one carrying a `matcher`) only participates when the rendered instance's
   * `metadata` satisfies the matcher — evaluated per-render, so a specialized displayName
   * appears/disappears as the instance's value changes without a re-scan. Unconditional
   * rules always participate (v1 path byte-identical). When `metadata` is omitted,
   * conditional rules are skipped (no instance to test).
   */
  getTemplateForClass(
    className: string,
    metadata?: Record<string, unknown>,
  ): { template: string; priority: number } | null {
    if (!this.initialized) return null;

    const direct = this.selectRule(this.rules.get(className), metadata);
    if (direct) return { template: direct.template, priority: direct.priority };

    const ancestors = this.getAncestorClasses(className);
    for (const ancestor of ancestors) {
      const inherited = this.selectRule(this.rules.get(ancestor), metadata);
      if (inherited) return { template: inherited.template, priority: inherited.priority };
    }

    return null;
  }

  /**
   * Return ALL participating rules for a class — the list the DisplayNameResolver composes into a
   * multi-prefix displayName (PREFIX COMPOSITION, req 1a550210). Mirrors getTemplateForClass's
   * direct-shadows-ancestor precedence: if ANY direct rule participates, EVERY participating direct
   * rule is returned (priority-DESC, already sorted); otherwise the participating rules of the first
   * ancestor level that has any. Each entry carries its spec sourceFile so the resolver can de-dup a
   * spec that applies to several of the note's classes. Empty when no rule participates (the resolver
   * then falls back to classTemplates / the default label). getTemplateForClass (single winner) is
   * retained for direct callers and byte-identical to `getParticipatingRules(...)[0]`.
   */
  getParticipatingRules(
    className: string,
    metadata?: Record<string, unknown>,
  ): ParticipatingRule[] {
    if (!this.initialized) return [];

    const direct = this.participatingOf(this.rules.get(className), metadata);
    if (direct.length > 0) return direct;

    for (const ancestor of this.getAncestorClasses(className)) {
      const inherited = this.participatingOf(this.rules.get(ancestor), metadata);
      if (inherited.length > 0) return inherited;
    }
    return [];
  }

  /**
   * Pick the highest-priority PARTICIPATING rule from a priority-sorted list — the single-winner
   * accessor still used by getTemplateForClass and direct tests. A rule participates if it is
   * unconditional (no matcher) OR its matcher is satisfied by the instance metadata (ruleParticipates).
   */
  private selectRule(
    rules: PrintNameRule[] | undefined,
    metadata?: Record<string, unknown>,
  ): PrintNameRule | null {
    if (!rules || rules.length === 0) return null;
    for (const rule of rules) {
      if (this.ruleParticipates(rule, metadata)) return rule;
    }
    return null;
  }

  /** Every participating rule from a (priority-sorted) list — the multi-rule sibling of selectRule. */
  private participatingOf(
    rules: PrintNameRule[] | undefined,
    metadata?: Record<string, unknown>,
  ): ParticipatingRule[] {
    if (!rules || rules.length === 0) return [];
    const out: ParticipatingRule[] = [];
    for (const rule of rules) {
      if (this.ruleParticipates(rule, metadata)) {
        out.push({
          template: rule.template,
          priority: rule.priority,
          sourceFile: rule.sourceFile,
          ...(rule.separator ? { separator: rule.separator } : {}),
        });
      }
    }
    return out;
  }

  /**
   * True when a rule participates in selection: unconditional (no matcher — v1 path, always
   * participates) OR its matcher is satisfied by the rendered instance metadata (per-render). When
   * `metadata` is omitted a conditional rule cannot be tested, so it is skipped.
   */
  private ruleParticipates(
    rule: PrintNameRule,
    metadata?: Record<string, unknown>,
  ): boolean {
    if (!rule.matcher) return true;
    if (!metadata) return false; // conditional rule but no instance to test → skipped
    return this.matcherSatisfied(rule.matcher, metadata);
  }

  /**
   * True when the rendered instance satisfies the rule's matcher, dispatched by kind:
   *  - "hostFunction": look the named function up in the injected registry and call it
   *    with (app, metadata) — a per-render, possibly cross-asset predicate (req d6cd2371).
   *    An UNREGISTERED name never participates (fail-closed): a conditional prefix must
   *    not appear when its predicate can't be evaluated.
   *  - "value": the instance's frontmatter value at `matcher.matchKey` equals `matchValue`
   *    under dual-IRI equality — both sides reduced to their identity set (UID + label
   *    forms via extractClassKeys) and the sets must intersect, so it is robust whether the
   *    status is stored as `[[<uid>]]`, `[[<uid>|label]]`, or the bare label (req ed4201d1;
   *    see sparql-iri-form-pre-verify).
   */
  private matcherSatisfied(
    matcher: DisplayNameMatcher,
    metadata: Record<string, unknown>,
  ): boolean {
    if (matcher.kind === "hostFunction") {
      // ⛔ `Object.hasOwn`, not a bare index: the name comes from USER FRONTMATTER, so a spec
      // naming `toString` or `constructor` would otherwise pick an Object.prototype member —
      // truthy, hence CALLED (a wrongly-applied spec), while `valueOf`/`hasOwnProperty` throw
      // TypeError uncaught and break naming for every asset of that class. Verified by
      // execution, not reasoning. Pre-existing since the `{}` default; it becomes load-bearing
      // now that req 5cd9fffe ships a registry and a test asserting fail-closed.
      // ⛔ `hasOwnProperty.call`, not `Object.hasOwn` (ES2022) — the plugin builds to `es2020`
      // and ships `isDesktopOnly: false`; esbuild transpiles syntax, not runtime APIs. Same
      // predicate, no runtime floor. See the note on `ownProperty` in keyPathResolver.
      if (
        !Object.prototype.hasOwnProperty.call(
          this.hostFunctions,
          matcher.hostFunction,
        )
      )
        return false;
      const fn = this.hostFunctions[matcher.hostFunction];
      if (typeof fn !== "function") return false;
      return fn(this.host, metadata);
    }
    // A matchKey CONTAINING a dot is a cross-asset key-path (req fedeaa6e): walk it with
    // the shared resolveKeyPath, hopping across the wikilink reference(s) it crosses. The
    // resolver is built LAZILY — only a dot-path pays for it. A single-component key takes
    // the flat read below, byte-for-byte the pre-fedeaa6e line, so the no-dot path cannot
    // regress structurally.
    //
    // ⛤ BOTH branches read own-only (req 4a2e6b80, closed for this one by issue #4059). A
    // one-component matchKey is a segment too — it comes from the same `matchPath` frontmatter —
    // so a bare index put `toString`/`constructor` on the Object.prototype path exactly as the
    // walk did. It read fail-closed only BY ACCIDENT of a downstream guard (`extractClassKeys`
    // rejects a non-string), not by decision here, and the two branches disagreed about the same
    // input. ⛤ This is also the branch that carries most of the traffic: 14 of the 16 `matchPath`
    // values in vault-my are single-component (ecorp 8 of 9, exodev 14 of 16). The remaining 2 ARE
    // dot-paths (`exo__Asset_prototype.exo__Instance_class`), so #4058's walk has live users too —
    // do not read this branch's majority as a reason to weaken that one.
    //
    // ⛔ Count `matchPath` shapes from RAW FRONTMATTER, never from SPARQL: the store emits the
    // wikilink TARGET IRI and DISCARDS the alias, while `resolveSinglePropertyKey` reads the key
    // from `split("|").pop()` — the alias. Every dot here lives in the alias, so a SPARQL count is
    // structurally blind to the very thing it is counting and reports "zero dot-paths". Both the
    // author and the reviewer of #4060 hit exactly that before catching it.
    //
    // ⛔ The discriminating input is an inherited STRING, not a prototype function — a function
    // is rejected downstream either way. See the call-site axis in
    // matcherSatisfied.noDotOwnProperty.test.ts; the helper-level axes in
    // keyPathResolver.ownProperty.test.ts cannot observe THIS wiring, which is the whole reason
    // that suite exists separately.
    const raw = matcher.matchKey.includes(".")
      ? resolveKeyPath(metadata, matcher.matchKey, this.createMetadataResolver())
      : ownProperty(metadata, matcher.matchKey);
    const instanceForms = this.extractClassKeys(raw);
    if (instanceForms.length === 0) return false;
    return instanceForms.some((form) => matcher.matchValues.includes(form));
  }

  /**
   * Resolve a wikilink-valued field into ALL identity forms of the referenced asset — the
   * raw wikilink form(s) via extractClassKeys PLUS, via one compile-time second hop, the
   * referenced asset's exo__Asset_uid AND exo__Asset_label. This closes the dual-IRI gap
   * fully: a field authored UID-canon `[[<uid>]]` still matches a value stored as the bare
   * label `[[<label>]]` (and vice versa), because both the UID and the label end up in the
   * set. Used symmetrically for BOTH exo__DisplayNameSpec_matchValue (an enum value) AND
   * exo__DisplayNameSpec_appliesToClass (a class) — see resolveMatchValues + the
   * appliesToClass registration in collectDisplayNameSpec (#3838 part 2). The hop runs once
   * per spec at scanVault — no per-render cost (the existing docstring promise).
   */
  private resolveIdentityForms(value: unknown): string[] {
    const raw = this.extractClassKeys(value);
    if (raw.length === 0) return [];
    const forms = new Set<string>(raw);
    for (const id of raw) {
      const fm = this.vault.resolveLinkpathFrontmatter(id);
      if (!fm) continue;
      const uid = fm.exo__Asset_uid;
      const label = fm.exo__Asset_label;
      if (typeof uid === "string" && uid.trim()) forms.add(uid.trim());
      if (typeof label === "string" && label.trim()) forms.add(label.trim());
    }
    return [...forms];
  }

  /**
   * Resolve exo__DisplayNameSpec_matchValue into ALL identity forms of the single accepted
   * value (the shared dual-IRI second hop — see resolveIdentityForms).
   */
  private resolveMatchValues(value: unknown): string[] {
    return this.resolveIdentityForms(value);
  }

  /**
   * Resolve exo__DisplayNameSpec_matchHostFunction to the registered host-function NAME
   * it references. Unlike matchPath/matchValue (which are wikilinks to property/enum
   * assets), this is a plain STRING datatype value — the name of a registered
   * display-matcher host function (e.g. "isEffortBlocked"). Takes the first element if an
   * array; strips surrounding wikilink brackets / quotes / whitespace defensively.
   */
  private resolveHostFunctionName(value: unknown): string | null {
    let raw = value;
    if (Array.isArray(raw)) {
      if (raw.length === 0) return null;
      raw = raw[0];
    }
    if (typeof raw !== "string") return null;

    const cleaned = raw
      .replace(/^\[\[|\]\]$/g, "")
      .replace(/^"|"$/g, "")
      .trim();
    return cleaned || null;
  }

  /**
   * Does this `exo__PrintedProperty_valueSource` value name the DisplayName individual?
   *
   * FAIL-OPEN by construction, like the neighbouring `_format`: anything unrecognised — a typo, a
   * future individual this build does not know, the Label individual itself — yields `false`,
   * i.e. today's behaviour. A naming engine must not blank a name over a mistyped declaration.
   *
   * ⛤ The `typeof value !== "string"` guard below carries no mutant, and the reason is
   * TYPE NARROWING, not runtime tolerance: `unwrapLinkTarget` calls `.replace()` straight on its
   * argument, so a genuinely non-string value reaching it would THROW. Remove the guard and the
   * call no longer compiles — a mutant that breaks compilation is the non-behavioural `BROKEN`
   * class (integration-test-revert-verify §A36), not evidence that an axis is vacuous.
   */
  private static declaresComposedSource(raw: unknown): boolean {
    let value = raw;
    if (Array.isArray(value)) {
      if (value.length === 0) return false;
      value = value[0];
    }
    if (typeof value !== "string") return false;
    const cleaned = unwrapLinkTarget(value).replace(/\.md$/, "");
    if (COMPOSED_VALUE_SOURCE_KEYS.has(cleaned)) return true;
    // ⛤ No alias branch: `unwrapLinkTarget` already yields the UID for `[[<uid>|<label>]]`, and a
    // bare label matches directly — so both authored forms are covered. Trusting an alias whose
    // UID is NOT in the set would mean believing the human-readable half of a reference over the
    // half that actually resolves, which is the drift vault-asset-creation warns about.
    return false;
  }

  createMetadataResolver(): MetadataResolver {
    return (wikilinkTarget: string): Record<string, unknown> | null => {
      // ⛤ The unwrap — brackets, quotes, and the display ALIAS — is shared with
      // `PropertiesDefinitionValuePatch`, which resolves the same authored value
      // through a different adapter. Letting each keep its own copy is how they
      // drifted after req fedeaa6e (#4041); the HOP stays each caller's own.
      const cleaned = unwrapLinkTarget(wikilinkTarget);
      if (!cleaned) return null;
  
      // The `.md`-suffix retry is the adapter's business (see VaultMetadataPort) —
      // the engine hands over an already-unwrapped target and asks once.
      const fm = this.vault.resolveLinkpathFrontmatter(cleaned);
      return fm ? { ...fm } : null;
    };
  }

  refresh(): void {
    this.scanVault();
  }

  /**
   * Debounced refresh for high-frequency callers (the metadataCache "changed" handler).
   * A burst of K change events (e.g. during a sync pull) collapses into ONE scanVault
   * ~300ms after the last event, instead of K full O(N) vault walks. This is the fix for
   * the iPhone crash-loop (iOS Jetsam kills Obsidian under the O(K·N) scan storm). The
   * immediate refresh() serves "resolved", which is just as frequent, so its caller throttles it.
   */
  scheduleRefresh(): void {
    // ⛤ `window.*` rather than the bare timers, as `obsidianmd/prefer-window-timers` requires
    // (disabling that rule is itself forbidden by eslint-comments/no-restricted-disable). Safe
    // here even though this module is `packages/core`, shared with the CLI's Node process:
    // scheduleRefresh has exactly ONE caller, ExocortexPlugin's metadataCache "changed" handler —
    // `grep -rn scheduleRefresh packages/cli/src` = 0 — so `window` always exists where it runs.
    // The field's type carries `number` for the same reason: window.setTimeout returns one.
    if (this.scanDebounceTimer !== null) {
      window.clearTimeout(this.scanDebounceTimer as number);
    }
    this.scanDebounceTimer = window.setTimeout(() => {
      this.scanDebounceTimer = null;
      this.scanVault();
    }, PRINT_NAME_RESCAN_DEBOUNCE_MS);
  }

  private scanVault(): void {
    this.rules.clear();
    this.classHierarchy.clear();

    const rawSpecs = new Map<string, RawDisplayNameSpec>();
    const rawParts: RawDisplayNamePart[] = [];

    // Only frontmatter is ever needed: collectDisplayNameSpec/collectDisplayNamePart take it
    // alone, and a rule's sourceFile comes from the spec's own exo__Asset_uid — never a path.
    for (const fm of this.vault.listFrontmatter()) {

      const instanceClass = this.cleanClassValue(fm.exo__Instance_class);

      if (
        instanceClass === DISPLAY_NAME_SPEC_CLASS ||
        instanceClass === DISPLAY_NAME_SPEC_CLASS_UID
      ) {
        this.collectDisplayNameSpec(fm, rawSpecs);
      } else if (
        instanceClass === PRINTED_PROPERTY_CLASS ||
        instanceClass === PRINTED_PROPERTY_CLASS_UID ||
        instanceClass === PRINTED_LITERAL_CLASS ||
        instanceClass === PRINTED_LITERAL_CLASS_UID
      ) {
        this.collectDisplayNamePart(fm, rawParts);
      }

      const superClass = this.cleanClassValue(fm.exo__Class_superClass);
      if (superClass && instanceClass) {
        const cleanedChild = this.cleanClassValue(fm.exo__Asset_label) || instanceClass;

        const existing = this.classHierarchy.get(cleanedChild);
        if (existing) {
          existing.push(superClass);
        } else {
          this.classHierarchy.set(cleanedChild, [superClass]);
        }
      }
    }

    this.compileDisplayNameSpecs(rawSpecs, rawParts);
  }

  /** Collect a raw exo__DisplayNameSpec instance (appliesToClass + priority). */
  private collectDisplayNameSpec(
    fm: Record<string, unknown>,
    rawSpecs: Map<string, RawDisplayNameSpec>,
  ): void {
    const uid = typeof fm.exo__Asset_uid === "string" ? fm.exo__Asset_uid.trim() : "";
    if (!uid) return;

    // appliesToClass second-hop symmetry (#3838 part 2): resolveIdentityForms (not the raw
    // extractClassKeys) so a spec authored bare-UID `[[<uid>]]` or bare-label `[[<label>]]`
    // still registers under BOTH the class UID AND its label — closing the same dual-IRI gap
    // matchValue already closed. Byte-identical for shipped specs (all author `[[uid|label]]`,
    // which extractClassKeys already expands to both forms — the hop adds nothing for them).
    const classKeys = this.resolveIdentityForms(fm.exo__DisplayNameSpec_appliesToClass);
    if (classKeys.length === 0) return;

    const rawPriority = fm.exo__DisplayNameSpec_priority;
    const priority =
      typeof rawPriority === "number"
        ? rawPriority
        : typeof rawPriority === "string" && rawPriority.trim() !== ""
          ? Number(rawPriority)
          : 0;

    // Value-equality specialization (v2 slice): resolve matchPath → the frontmatter key it
    // inspects (single-hop, same wikilink resolution as a PrintedProperty ref) and
    // matchValue → the accepted identity set (all forms of the ONE accepted value). A
    // value-equality matcher is set only when BOTH are present.
    const matchKey = this.resolvePropertyKey(fm.exo__DisplayNameSpec_matchPath);
    const matchValues = this.resolveMatchValues(fm.exo__DisplayNameSpec_matchValue);
    const hasValueMatcher = matchKey !== null && matchValues.length > 0;

    // Host-function specialization (v2 slice, req d6cd2371): resolve matchHostFunction →
    // the registered host-function NAME (a plain string, not a wikilink). Carried on the
    // raw spec; the union matcher is built in compileDisplayNameSpecs. Absent both → the
    // spec stays unconditional (v1 path).
    const hostFunction = this.resolveHostFunctionName(fm.exo__DisplayNameSpec_matchHostFunction);

    // Separator (issue #4012). Taken VERBATIM — the surrounding spaces of " · " are
    // meaningful. Absent/empty → the v1 join("") path, byte-identical.
    const rawSeparator = fm.exo__DisplayNameSpec_separator;
    const separator =
      typeof rawSeparator === "string" && rawSeparator !== "" ? rawSeparator : undefined;

    rawSpecs.set(uid, {
      uid,
      classKeys,
      priority: Number.isFinite(priority) ? priority : 0,
      ...(hasValueMatcher ? { matchKey: matchKey ?? undefined, matchValues } : {}),
      ...(hostFunction ? { hostFunction } : {}),
      ...(separator ? { separator } : {}),
    });
  }

  /** Collect a raw exo__PrintedProperty / exo__PrintedLiteral part (of + order + payload). */
  private collectDisplayNamePart(
    fm: Record<string, unknown>,
    rawParts: RawDisplayNamePart[],
  ): void {
    const specUid = this.cleanClassValue(fm.exo__DisplayNamePart_of);
    if (!specUid) return;

    const rawOrder = fm.exo__DisplayNamePart_order;
    const order =
      typeof rawOrder === "number"
        ? rawOrder
        : typeof rawOrder === "string" && rawOrder.trim() !== ""
          ? Number(rawOrder)
          : NaN;
    if (!Number.isFinite(order)) return;

    // exo__PrintedProperty → resolve the referenced property's frontmatter key (all wikilink forms).
    const propertyKey = this.resolvePropertyKeyList(fm.exo__PrintedProperty_property);
    const rawLiteral = fm.exo__PrintedLiteral_literal;
    const literal = typeof rawLiteral === "string" ? rawLiteral : undefined;

    // Per-part value format (issue #4012) — only meaningful for a printed PROPERTY.
    const rawFormat = fm.exo__PrintedProperty_format;
    const format =
      typeof rawFormat === "string" && rawFormat.trim() !== "" ? rawFormat.trim() : undefined;

    // Per-part value SOURCE (req ff1482f2, issue #4303): which NAME of the referenced asset this
    // part prints. Absent — or any value that is not the DisplayName individual — means the
    // label, i.e. exactly today's behaviour, so every live part stays byte-identical.
    const preferComposed = PrintNameRuleService.declaresComposedSource(
      fm.exo__PrintedProperty_valueSource,
    );

    if (propertyKey) {
      rawParts.push({
        specUid,
        order,
        propertyKey,
        ...(format ? { format } : {}),
        ...(preferComposed ? { preferComposed } : {}),
      });
    } else if (literal !== undefined) {
      rawParts.push({ specUid, order, literal });
    }
  }

  /**
   * Compile collected specs + parts into template strings and register them as
   * high-priority PrintNameRules (so they win over the TS classTemplates cold-start
   * seeds). Each spec is indexed under BOTH its class UID and label.
   */
  private compileDisplayNameSpecs(
    rawSpecs: Map<string, RawDisplayNameSpec>,
    rawParts: RawDisplayNamePart[],
  ): void {
    const partsBySpec = new Map<string, RawDisplayNamePart[]>();
    for (const part of rawParts) {
      const arr = partsBySpec.get(part.specUid);
      if (arr) arr.push(part);
      else partsBySpec.set(part.specUid, [part]);
    }

    for (const spec of rawSpecs.values()) {
      const parts = (partsBySpec.get(spec.uid) ?? []).slice().sort((a, b) => a.order - b.order);
      if (parts.length === 0) continue;

      const template = parts
        .map((p) => {
          if (!p.propertyKey) return p.literal ?? "";
          // A declared format rides INSIDE the placeholder (`{{key::FORMAT}}`) because it is a
          // per-PART setting while the compiled artifact is one string per spec. The declared
          // value SOURCE rides the same way, as `!displayName` (req ff1482f2).
          const source = p.preferComposed ? `!${COMPOSED_SOURCE_MARKER}` : "";
          return p.format
            ? `{{${p.propertyKey}::${p.format}${source}}}`
            : `{{${p.propertyKey}${source}}}`;
        })
        .join(spec.separator ?? "");
      if (!template.trim()) continue;

      const priority = DISPLAY_NAME_SPEC_BASE_PRIORITY + spec.priority;

      // Build the union matcher. A spec MAY carry EITHER a value-equality matcher OR a
      // host-function matcher (v2 single-matcher slice). If a spec somehow declares both,
      // value-equality takes precedence (deterministic; conjunctions are a future
      // exo__DisplayNameMatcher).
      let matcher: DisplayNameMatcher | undefined;
      if (spec.matchKey && spec.matchValues && spec.matchValues.length > 0) {
        matcher = { kind: "value", matchKey: spec.matchKey, matchValues: spec.matchValues };
      } else if (spec.hostFunction) {
        matcher = { kind: "hostFunction", hostFunction: spec.hostFunction };
      }

      for (const classKey of spec.classKeys) {
        if (!classKey) continue;
        const rule: PrintNameRule = {
          className: classKey,
          template,
          priority,
          sourceFile: spec.uid,
          ...(matcher ? { matcher } : {}),
          ...(spec.separator ? { separator: spec.separator } : {}),
        };
        const existing = this.rules.get(classKey);
        if (existing) {
          existing.push(rule);
          existing.sort((a, b) => b.priority - a.priority);
        } else {
          this.rules.set(classKey, [rule]);
        }
      }
    }
  }

  /**
   * Resolve a property reference to the ONE frontmatter KEY it names.
   * Handles every wikilink form so a spec authored either way works:
   *  - `[[uid|label]]` → the alias is the key (fast path, no hop);
   *  - `[[exo__Asset_label]]` → the bare target is already the key;
   *  - `[[<uid>]]` (UID-canon strip-alias) → second hop: read the referenced property
   *    asset's exo__Asset_label (which equals its frontmatter key).
   */
  private resolvePropertyKey(value: unknown): string | null {
    // ⛔ SINGLE-key resolution — do NOT give this the preference-list semantics of
    // `resolvePropertyKeyList` below. Its caller is `exo__DisplayNameSpec_matchPath`,
    // whose matcher (`matcherSatisfied`) looks the resolved key up in the note's
    // frontmatter: a joined `a|b` string is not a frontmatter key, so the lookup
    // would yield `undefined` → `extractClassKeys([])` → the matcher NEVER fires and
    // the conditional spec silently drops out of `getParticipatingRules`. A
    // multi-value input therefore keeps the pre-list behaviour (take the first).
    if (Array.isArray(value)) {
      if (value.length === 0) return null;
      return this.resolveSinglePropertyKey(value[0]);
    }
    return this.resolveSinglePropertyKey(value);
  }

  /**
   * Resolve an `exo__PrintedProperty_property` reference to the frontmatter key(s)
   * the part prints.
   *
   * A MULTI-VALUE property is an ORDERED PREFERENCE LIST, not a set: "print the
   * first of these that has a value". Compiled into the placeholder as `a|b|c`;
   * `DisplayNameTemplateEngine.resolveValue` walks the candidates in order and
   * returns the first non-empty render.
   *
   * WHY a list and not N parts: N parts would print EVERY candidate that is set
   * (an effort carrying both an end and a start timestamp would render both dates),
   * which is a concatenation, not a preference.
   *
   * Single-value input delegates to `resolvePropertyKey` and is byte-identical to
   * the pre-list implementation.
   */
  private resolvePropertyKeyList(value: unknown): string | null {
    // ⛤ The multiplicity SEMANTICS live in core's `resolvePreferenceList` so the
    // other consumer of this predicate (`ConceptDefinitionSpecService`) cannot
    // drift from them (#4050). Per-reference resolution stays here, because the
    // two subsystems resolve ONE reference through different adapters by
    // construction — that difference is not the divergence.
    return resolvePreferenceList(value, (v) => this.resolveSinglePropertyKey(v));
  }

  /** Resolve ONE `exo__PrintedProperty_property` reference to its frontmatter key. */
  private resolveSinglePropertyKey(raw: unknown): string | null {
    if (typeof raw !== "string") return null;

    const cleaned = raw
      .replace(/^\[\[|\]\]$/g, "")
      .replace(/^"|"$/g, "")
      .trim();
    if (!cleaned) return null;

    if (cleaned.includes("|")) {
      const label = cleaned.split("|").pop()?.trim();
      return label || null;
    }

    const target = cleaned.replace(/\.md$/, "").trim();
    if (!target) return null;

    // Second hop: resolve the bare target to a property asset and use its label.
    const targetFm = this.vault.resolveLinkpathFrontmatter(target);
    if (targetFm) {
      const label = targetFm.exo__Asset_label;
      if (typeof label === "string" && label.trim()) return label.trim();
    }

    // Fallback: the bare value is itself the frontmatter key.
    return target;
  }

  /**
   * Extract the class match-keys from an appliesToClass wikilink. Returns BOTH the
   * link target (UID) and the alias/label when a "|" is present, so an asset whose
   * exo__Instance_class keys by UID (`[[<uid>]]`) OR by label (`[[<uid>|label]]`)
   * both match the same spec (#2110 dual-keying).
   */
  private extractClassKeys(value: unknown): string[] {
    let raw = value;
    if (Array.isArray(raw)) {
      if (raw.length === 0) return [];
      raw = raw[0];
    }
    if (typeof raw !== "string") return [];

    const cleaned = raw
      .replace(/^\[\[|\]\]$/g, "")
      .replace(/^"|"$/g, "")
      .trim();
    if (!cleaned) return [];

    if (cleaned.includes("|")) {
      const [target, label] = cleaned.split("|");
      return [target.trim().replace(/\.md$/, ""), label.trim()].filter(
        (k): k is string => Boolean(k),
      );
    }
    return [cleaned.replace(/\.md$/, "")];
  }

  private getAncestorClasses(className: string): string[] {
    const ancestors: string[] = [];
    const visited = new Set<string>();
    const queue = [className];

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current || visited.has(current)) continue;
      visited.add(current);

      const parents = this.classHierarchy.get(current);
      if (parents) {
        for (const parent of parents) {
          if (!visited.has(parent)) {
            ancestors.push(parent);
            queue.push(parent);
          }
        }
      }
    }

    return ancestors;
  }

  private cleanClassValue(value: unknown): string | null {
    if (!value) return null;

    if (Array.isArray(value)) {
      if (value.length === 0) return null;
      return this.cleanClassValue(value[0]);
    }

    if (typeof value !== "string") return null;

    let cleaned = value
      .replace(/^\[\[|\]\]$/g, "")
      .replace(/^"|"$/g, "")
      .trim();

    if (cleaned.includes("|")) {
      const last = cleaned.split("|").pop();
      cleaned = (last ?? cleaned).trim();
    }

    return cleaned || null;
  }

  getRulesCount(): number {
    let count = 0;
    for (const rules of this.rules.values()) {
      count += rules.length;
    }
    return count;
  }
}
