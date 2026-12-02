import { Command } from "commander";
import { resolve, relative, dirname, isAbsolute, sep as pathSep } from "path";
import { existsSync, readFileSync, writeFileSync } from "fs";
import {
  FrontmatterService,
  serializeYamlScalar,
  STRING_SCALAR_PROPERTIES,
  emptyPropertyValueForm,
  decodeYamlSequenceItem,
  listItemIdentity,
  blockScalarAsSequenceItem,
} from "@kitelev/exocortex-core";
import { NodeFsAdapter } from "../adapters/NodeFsAdapter.js";
import { WikilinkValidator } from "../services/WikilinkValidator.js";
import { PropertyNameValidator } from "../services/PropertyNameValidator.js";
import { ErrorHandler } from "../utils/ErrorHandler.js";
import { guardStdioAgainstClosedReader } from "../utils/stdioClosedReader.js";
import {
  VaultNotFoundError,
  InvalidArgumentsError,
} from "../utils/errors/index.js";
import { resolveCoLocationFolder } from "../executors/folderRepairHelpers.js";
import { assertIsDefinedByIsOntology } from "./isDefinedByRangeGuard.js";
import {
  DEFAULT_TIMEZONE,
  UPDATED_AT_KEY,
  guardedRouteFor,
  renderGuardedRouteResolved,
  renderGuardRefusal,
  IMMUTABLE_PROPERTIES,
  canonicalYamlKey,
  guardedReason,
  stampTimestamp,
} from "./propertyMutationShared.js";
import { CommandNameRegistry } from "../services/CommandNameRegistry.js";

const ISDEFINEDBY_KEY = "exo__Asset_isDefinedBy";

/**
 * A settable value must be a scalar (string / number / boolean) or an array of
 * scalars. A nested object would serialise to the literal `[object Object]`
 * (silent corruption) and `null` is ambiguous with "unset" — reject both
 * fail-loud (#3795 review M1).
 */
function assertScalarOrScalarArray(value: unknown): void {
  const isScalar = (v: unknown): boolean =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean";
  if (isScalar(value)) return;
  if (Array.isArray(value) && value.every(isScalar)) return;
  const kind =
    value === null
      ? "null"
      : Array.isArray(value)
        ? "an array with non-scalar elements"
        : typeof value;
  throw new Error(
    `--input.value must be a scalar (string/number/boolean) or an array of scalars, not ${kind}`,
  );
}

/**
 * An EMPTY value is refused fail-loud (req 501cdf2c): writing `prop: ""` creates
 * a junk key that LOOKS like a successful clear, and a consumer branching on
 * "does the property exist" starts seeing it as present-with-an-empty-value.
 * Clearing has its own command (`remove-property`), which the message names.
 *
 * ⛤ WIDENED by req `5d2c7ede-b053-4dac-a667-7c4f5e4b22da` (issue #4516) from a
 * literal `=== ""` to the shared {@link emptyPropertyValueForm}, which also
 * names an EMPTY LIST. `--input '{"value":[]}'` used to pass
 * `assertScalarOrScalarArray` (an empty array IS an array of scalars,
 * vacuously) and write a BARE `prop:` key — the very "junk key that looks like
 * a cleared property" this message describes. Measured 2026-10-03 on
 * `origin/main` `eb12e620`: on an EXISTING property it additionally DESTROYED
 * the value (`"Existing channel"` → `null`), so the damage was data loss and
 * not only a stray key.
 *
 * ⛔ The predicate's `null` branch is UNREACHABLE on this path, and that is
 * deliberate rather than overlooked: `assertScalarOrScalarArray` runs FIRST
 * (line order below) and refuses `null` with its own, more specific message
 * (`--input.value must be a scalar … not null`). The shared predicate carries
 * the branch for the OTHER writer, `createUpdatePropertyService`, where `null`
 * does arrive and did write `prop: null`. ⇒ a mutant removing the null branch
 * reddens that writer's axes, not these — by construction.
 *
 * ⛔ The predicate is STRICT (`=== ""`), NOT `String(value).trim() === ""`.
 * A whitespace-ONLY value is legitimate and live: a measurement of all three
 * canonical vaults (34 327 files / 331 263 keys, 2026-08-23) found **0** carriers
 * of `key: ""` but **15** of `key: " "` — `exo__PrintedLiteral_literal` (9) and
 * `exo__DisplayNameSpec_separator` (6). `create --property k=<value>` strips the
 * surrounding spaces, so `set-property --value ' · '` is the ONLY documented way
 * to write them: a `trim()` predicate would make those two properties unwritable
 * by any command. Symmetry with the property-NAME check is restored in SPIRIT
 * (both sides are validated) but deliberately NOT in the letter of the predicate.
 *
 * ⛤ Wording is chosen against `classifyMessage` (ErrorHandler), which picks the
 * process exit code by SUBSTRING — "modified" would route to
 * CONCURRENT_MODIFICATION, "Invalid" to INVALID_ARGUMENTS. This message carries
 * none of those, so it classifies as GENERAL_ERROR, exactly like the sibling
 * name-check and guarded-route refusals.
 */
function assertNonEmptyValue(property: string, value: unknown): void {
  const form = emptyPropertyValueForm(value);
  if (form === undefined) return;
  throw new Error(
    `Refusing to set "${property}" to an EMPTY value — ${form} ` +
      `rather than clearing the property. To delete it use:  exocortex remove-property <path> --property ${property} --vault <v>`,
  );
}

/**
 * A SCALAR written over a NON-EMPTY list on disk is refused before any write
 * (req 0aaee5d2-d0ab-4bb3-8cae-4a8189187352, RFC c9ba1882 step 1).
 *
 * The write itself is a whole-value replacement, so `--value <one link>` on a
 * list of two links used to answer rc=0 / `"changed":true` and leave ONE link
 * on disk — values lost behind a success code (RFC c9ba1882 §С1, CLI 17.22.33).
 *
 * ⛤ The ground is the FORM ON DISK (`parseObject` returns an array), not the
 * TBox cardinality: the three properties of the RFC's signals
 * (`exo__Asset_relates`, `aliases`, `exocmd__Grounding_propertyDefault`) do
 * not declare `Multiple` (RFC §С6), so a cardinality rule would not see them.
 *
 * ⛔ An EMPTY list (`key: []`, a bare `key:`) is not refused: it holds no value
 * to lose, and a scalar over it is the same write it was before.
 *
 * The message carries the property, the count on disk and BOTH ways out — the
 * requirement locks that COMPOSITION (not the phrasing). Its wording avoids the
 * substrings `classifyMessage` routes on ("modified", "Invalid", "not found",
 * "Not a"), so it exits 1 (GENERAL_ERROR), like the EMPTY-value refusal.
 */
function assertNotScalarOverList(
  property: string,
  value: unknown,
  onDisk: unknown,
): void {
  if (Array.isArray(value)) return;
  if (!Array.isArray(onDisk) || onDisk.length === 0) return;
  const n = onDisk.length;
  throw new Error(
    `Refusing to replace a list with a scalar: "${property}" has ${n} value${n === 1 ? "" : "s"} on disk. ` +
      `Use --append to add one value, or --input with a JSON array to replace the whole list.`,
  );
}

/**
 * `--append` (req 0aaee5d2) — the list that results from appending ONE value,
 * with the semantics of the `property_append` grounding step:
 * - property absent, or an empty list on disk → a list of one;
 * - a scalar on disk → it becomes the first item (a block scalar re-indented
 *   to stand as a list item, issue #4379), the new value the second;
 * - the value already in the list (by the core list-item identity: a link with
 *   an alias is the same item as the bare link) → `null`, i.e. a no-op.
 *
 * Existing items are returned RAW, exactly as they sit on disk, so a write
 * changes only the line it adds. The new item is `serialized` — the same form an
 * array element of a plain `set-property` gets (per-property quoting rule and
 * declared range).
 */
function appendedList(onDisk: unknown, serialized: unknown): unknown[] | null {
  const existing: string[] = Array.isArray(onDisk)
    ? (onDisk as string[])
    : onDisk !== undefined
      ? [blockScalarAsSequenceItem(String(onDisk))]
      : [];
  const identityOf = (raw: string): string =>
    listItemIdentity(decodeYamlSequenceItem(raw));
  const added = identityOf(String(serialized));
  if (existing.some((item) => identityOf(item) === added)) return null;
  return [...existing, serialized];
}

interface SetPropertyOptions {
  vault: string;
  input?: string;
  property?: string;
  value?: string;
  append?: boolean;
  skipWikilinkValidation?: boolean;
  timezone?: string;
  frozenClock?: string;
  dryRun?: boolean;
  yes?: boolean;
}

/**
 * Resolve the (property, value) pair from either `--input '{...}'` (JSON-typed
 * value) or the `--property <name> --value <string>` convenience form. Mutually
 * exclusive.
 */
function resolvePropertyAndValue(options: SetPropertyOptions): {
  property: string;
  value: unknown;
  append: boolean;
} {
  const flagAppend = options.append === true;
  const hasInput = options.input !== undefined;
  const hasProperty = options.property !== undefined;

  if (hasInput && hasProperty) {
    throw new InvalidArgumentsError(
      "Pass --input OR --property/--value, not both.",
      `set-property <path> --input '{"property":"<name>","value":<v>}'`,
    );
  }

  if (hasInput) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(options.input as string);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`--input: invalid JSON (${msg})`);
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error(
        `--input must be a JSON object of the form {"property":"<name>","value":<v>}`,
      );
    }
    const obj = parsed as Record<string, unknown>;
    const property = obj.property;
    if (typeof property !== "string" || property.trim().length === 0) {
      throw new Error(`--input.property must be a non-empty string`);
    }
    if (!("value" in obj)) {
      throw new Error(`--input.value is required`);
    }
    if ("append" in obj && typeof obj.append !== "boolean") {
      throw new Error(`--input.append must be a boolean (true / false)`);
    }
    return {
      property: property.trim(),
      value: obj.value,
      append: flagAppend || obj.append === true,
    };
  }

  if (hasProperty) {
    if (options.value === undefined) {
      throw new Error(
        `--property requires --value (or use --input for a typed/array value)`,
      );
    }
    return {
      property: (options.property as string).trim(),
      value: options.value,
      append: flagAppend,
    };
  }

  throw new InvalidArgumentsError(
    "No property provided.",
    `set-property <path> --input '{"property":"<name>","value":<v>}'  OR  set-property <path> --property <name> --value <string>`,
  );
}

/**
 * Pre-format a value for `FrontmatterService.updateProperty` (which writes
 * verbatim — callers pre-format, mirroring `GroundingExecutor.executePropertySet`
 * and the create path). `serializeYamlScalar` keeps booleans/numbers bare, keeps
 * ISO datetimes bare (native date type), and quotes wikilinks (`[[uid]]` →
 * `"[[uid]]"`) plus any YAML-unsafe value.
 *
 * The second argument (`quoteAmbiguousScalars`) is decided PER PROPERTY, exactly
 * as the create path does it (`MetadataHelpers` → `STRING_SCALAR_PROPERTIES.has(key)`).
 * Passing a constant `true` — as this function used to — applied the
 * string-semantic rule to EVERY property, so a scalar-shaped `--value` string
 * (`2026-08-09`, `3`, `true`) was quoted and parsed back as a STRING on
 * properties that should keep their native YAML type. The same property written
 * by `create` stayed bare, so one property carried two types across the vault
 * depending on which command touched it last (ems__Bug 34b0a52c).
 *
 * ⛤ The lookup uses the CANONICAL yaml key (#3944), not the raw `--property`
 * value: `exo__Asset_aliases` is stored under the bare `aliases:` key, and
 * `aliases` is the member of `STRING_SCALAR_PROPERTIES` — keying on the raw name
 * would drop the quoting guarantee for that spelling. `exo__Asset_label` is the
 * other member of the set, but it is guarded to `apply set-label` and never
 * reaches this function — `aliases` is the only reachable member here.
 *
 * The `--input` JSON path is unaffected for a NUMBER or BOOLEAN value: it is not
 * a string, so `serializeYamlScalar` emits it bare regardless of this flag. A
 * JSON STRING shares this serializer with `--value` and therefore behaves
 * identically to it — by design, since the rule is per-property, not
 * per-input-form. A caller that needs a scalar-shaped value to survive as a
 * string on a non-string-semantic property pre-wraps it (`"value": "\"007\""`);
 * `serializeYamlScalar` passes an already-double-quoted scalar through verbatim.
 *
 * Ticket 2227d660 — the third argument, `declaredRange`, is the property's
 * `exo__Property_range` as the mounted TBox declares it (read by the SAME
 * one-pass scan `PropertyNameValidator` already runs for the key check, so it
 * costs no extra IO). With it the scalar is typed by the DECLARATION rather
 * than by its shape: a canonical `-1001234567890` under `xsd:integer` stays
 * bare (the shape rule quoted it into an `xsd:string` literal — an
 * `sh:datatype` violation once `ems__Reminder_chatId` became `xsd:integer`,
 * ticket d72aba19 G2), a numeric `--value` under `xsd:string` is quoted. No
 * mounted def / no range → `undefined` → exactly the per-property rule above.
 */
function serializeForWrite(
  value: unknown,
  yamlKey: string,
  declaredRange?: readonly string[],
): unknown {
  const quoteAmbiguous = STRING_SCALAR_PROPERTIES.has(yamlKey);
  if (Array.isArray(value)) {
    return value.map((v) =>
      serializeYamlScalar(v, quoteAmbiguous, declaredRange),
    );
  }
  return serializeYamlScalar(value, quoteAmbiguous, declaredRange);
}

/**
 * `exocortex set-property <path>` — a generic, guarded CLI primitive that sets an
 * arbitrary non-guarded frontmatter property on an EXISTING vault asset, closing
 * the recurring "I had to raw-Edit a property" dogfooding gap (issue #3795) and
 * subsuming the `exo__Asset_isDefinedBy` repoint (issue #3848, with a co-location
 * re-validation warning).
 *
 * Homoiconicity Invariant (Q1/Q3): user-configurable SEMANTICS (status state
 * machine, criticality zones, parent/label with their preconditions) stay
 * homoiconic and keep their dedicated `exocmd__Command` groundings — the guard
 * here REFUSES those properties so they are not bypassed. An arbitrary
 * scalar/boolean/enum/wikilink property is not a state machine; per Q3 this is a
 * core-of-processing concern (a bare CLI verb, like `create`, that bypasses
 * groundings), so a single generic primitive is the right home.
 */
export function setPropertyCommand(): Command {
  return new Command("set-property")
    .description(
      "Set an arbitrary non-guarded frontmatter property on an existing vault asset (bumps exo__Asset_updatedAt only when the value actually changed; a no-op leaves the file byte-identical). Refuses state-machine-guarded properties (status/zone/parent/label/fact-timestamps) — those keep their dedicated `apply` commands. Issues #3795 / #3848.",
    )
    .argument("<path>", "Vault-relative path to the target asset")
    .option("--vault <path>", "Path to Obsidian vault", process.cwd())
    .option(
      "--input <json>",
      'JSON {"property":"<name>","value":<v>} — value is JSON-typed (boolean/number/string/array). Primary form.',
    )
    .option(
      "--property <name>",
      "Property name (string-value convenience form; pair with --value; use --input for boolean/number/array values)",
    )
    .option(
      "--value <value>",
      "Property value as a string (pair with --property; use --input for typed/array values)",
    )
    .option(
      "--append",
      'Append ONE value to the list instead of replacing the whole value (also `"append": true` in --input). A value already in the list is a no-op. Without it, a scalar over a non-empty list on disk is refused.',
    )
    .option(
      "--skip-wikilink-validation",
      "Skip [[...]] wikilink existence validation",
    )
    .option(
      "--timezone <tz>",
      "Timezone for the exo__Asset_updatedAt bump (defaults to Asia/Almaty)",
    )
    .option(
      "--frozen-clock <iso>",
      "Freeze the updatedAt clock to an ISO timestamp for test/replay",
    )
    .option("--dry-run", "Preview the resulting frontmatter without writing")
    .option(
      "--yes",
      "Accepted for symmetry with the apply/create subcommands (set-property is non-interactive; no-op)",
    )
    .action(async (pathArg: string, options: SetPropertyOptions) => {
      // ⛔ FIRST statement, and the paired half of dropping process.exit(0) at the
      // end of the success path (#4444). The exit was also what terminated the
      // process BEFORE the OS delivered the asynchronous EPIPE that a reader
      // closing its end mid-write causes; without both halves the truncation fix
      // trades one regression for another — measured on `get-body` (#4447) and on
      // `set-body` (#4443, round-1 review) as rc=1 plus a Node stack trace on the
      // very `--dry-run | less` invocation the fix exists for.
      guardStdioAgainstClosedReader();
      try {
        const vaultPath = resolve(options.vault);
        if (!existsSync(vaultPath)) {
          throw new VaultNotFoundError(vaultPath);
        }

        // Resolve + guard the target path (must be inside the vault). Mirrors
        // `apply`'s vault-relative canonicalisation (issue #3788).
        const targetPath = resolve(vaultPath, pathArg);
        const vaultRelative = relative(vaultPath, targetPath);
        if (
          vaultRelative === ".." ||
          vaultRelative.startsWith(`..${pathSep}`) ||
          isAbsolute(vaultRelative)
        ) {
          throw new Error(
            `Target is outside the vault: ${pathArg} (vault: ${vaultPath})`,
          );
        }

        // Read directly and surface a friendly not-found on ENOENT — avoids an
        // `existsSync` check-then-read/write pair (js/file-system-race, #3907):
        // the file could change between the check and the later write. Mirrors
        // the same fix already applied in `repair-frontmatter.ts`.
        let original: string;
        try {
          original = readFileSync(targetPath, "utf-8");
        } catch (readError) {
          if ((readError as NodeJS.ErrnoException).code === "ENOENT") {
            throw new Error(`Target file not found: ${pathArg}`);
          }
          throw readError;
        }
        // Only mutate a real asset (has an exo__Asset_uid). Refuse a bare
        // markdown file so `set-property` never silently mutates a non-asset.
        if (!/^\s*exo__Asset_uid:/m.test(original)) {
          throw new Error(
            `Not a vault asset (no exo__Asset_uid): ${vaultRelative}. set-property only mutates existing assets.`,
          );
        }

        const {
          property: rawProperty,
          value,
          append,
        } = resolvePropertyAndValue(options);
        // Normalise a full-IRI-shaped property to prefixed form so the guard
        // denylists (prefixed keys) still match (mirrors executePropertySet).
        const property = FrontmatterService.normalizeIRI(rawProperty);

        // ── Guards (checked BEFORE any write → the file is untouched on a refusal) ──
        const immutableReason = guardedReason(IMMUTABLE_PROPERTIES, property);
        if (immutableReason !== undefined) {
          throw new Error(
            `Refusing to set "${property}" — ${immutableReason}.`,
          );
        }
        // Render the route against the LIVE vault: a listed cliName that `apply`
        // cannot resolve is not a sanctioned path, and offering it as one is how
        // three phantoms left users with no path at all (req 72419d3c, issue #4103).
        // An empty registry fails OPEN — see renderGuardedRouteResolved.
        const guardedRoute = guardedRouteFor(property);
        if (guardedRoute !== undefined) {
          const known = await new CommandNameRegistry(vaultPath).collect();
          throw new Error(
            renderGuardRefusal(
              "set",
              "set-property",
              property,
              renderGuardedRouteResolved(guardedRoute, known),
            ),
          );
        }

        // Validate the property NAME against the mounted TBox (RFC 430e84f1, P2 —
        // parity with `create`). A NON-guarded key whose name does not exist in
        // the mounted TBox is rejected fail-loud with a fuzzy suggestion + a
        // machine-readable `{ unknown, suggestions }` structured error, so an LLM
        // agent's typo (`ems__Effort_parentEffort`) cannot silently write a DEAD
        // property. Runs AFTER the guard checks above (guarded/immutable props are
        // REAL names routed to dedicated commands — validation only sees the
        // "everything else" non-guarded class). Reuses the P1 collector: one-pass
        // mounted-TBox scan, fail-open when NO property defs are mounted
        // (degenerate/partial profile). No skip flag — no bot escape-hatch (#6).
        const propertyNameValidator = new PropertyNameValidator(vaultPath, {
          warn: (msg) => process.stderr.write(`⚠ ${msg}\n`),
        });
        await propertyNameValidator.validate([property]);

        // Reject a non-scalar / non-scalar-array value (fail-loud, #3795 review M1).
        assertScalarOrScalarArray(value);

        // Reject an EMPTY value (req 501cdf2c). Runs HERE — with the other VALUE
        // checks, AFTER every NAME guard — not inside `resolvePropertyAndValue`.
        // Measured 2026-08-23 on the published CLI: `--property ems__Effort_status
        // --value ""` currently refuses with the dedicated-command route, and that
        // is the correct answer for a guarded property (the name is real, only the
        // route is wrong). Validating the value earlier would hijack it into
        // "empty value" and REGRESS a behavior the ticket records as correct.
        // Placing it here also covers BOTH doors (`--input` and `--property/--value`)
        // by construction, since both branches of `resolvePropertyAndValue` land here.
        assertNonEmptyValue(rawProperty, value);

        // req 0aaee5d2 — the LIST-vs-SCALAR checks. Placed with the other VALUE
        // checks, after every NAME guard (a guarded / immutable / unknown name
        // keeps its own message, `--append` included), and before any write, so
        // both doors (`--input` and `--property/--value`) and `--dry-run` refuse
        // alike. The on-disk form is read under the CANONICAL key (#3944), the
        // key the write below goes to.
        const fm = new FrontmatterService();
        const yamlKey = canonicalYamlKey(property);
        const onDisk = (fm.parseObject(original) ?? {})[yamlKey];
        if (append) {
          if (Array.isArray(value)) {
            throw new Error(
              `--append adds ONE value; got an array for "${property}". To replace the whole list use --input with a JSON array (without --append).`,
            );
          }
        } else {
          assertNotScalarOverList(property, value, onDisk);
        }

        // Wikilink existence validation — the CLI/Bash write path bypasses the
        // PreToolUse validate-wikilinks hook, so validate here like `create`.
        if (!options.skipWikilinkValidation) {
          const validator = new WikilinkValidator(new NodeFsAdapter(vaultPath));
          const values = Array.isArray(value) ? value : [value];
          for (const v of values) {
            if (typeof v === "string") {
              await validator.validateValue(v);
            }
          }
        }

        // RANGE guard for exo__Asset_isDefinedBy (ticket d8c3c86b). Placed after
        // the wikilink check (a dangling reference keeps ITS message) and before
        // any write, so a repoint onto a non-ontology is refused on every path —
        // `--property/--value` and `--input` alike, since both land here.
        if (property === ISDEFINEDBY_KEY) {
          await assertIsDefinedByIsOntology(
            value,
            new NodeFsAdapter(vaultPath),
            vaultRelative,
            "set-property",
          );
        }

        // Apply the property, then bump exo__Asset_updatedAt — ONLY when the
        // property write actually changed the file (ticket 6ffac10e).
        //
        // Writes go under the CANONICAL YAML key (issue #3944, `yamlKey` above):
        // `exo__Asset_aliases` maps to the bare `aliases:` key so we update it in
        // place rather than adding a duplicate literal `exo__Asset_aliases:`.
        //
        // Ticket 2227d660: the declared range is keyed by the property NAME
        // (`prefix__Name` label of the mounted def) — the canonical `aliases`
        // key has no TBox def and keeps its `STRING_SCALAR_PROPERTIES` rule.
        const declaredRange =
          await propertyNameValidator.declaredRange(property);
        const serialized = serializeForWrite(value, yamlKey, declaredRange);
        let afterSet: string;
        if (append) {
          // A value already in the list is a no-op: the file is left as it is
          // (not even re-serialised — a flow list `[a, b]` would otherwise be
          // rewritten in block form by a write that changes nothing).
          const merged = appendedList(onDisk, serialized);
          afterSet =
            merged === null
              ? original
              : fm.updateProperty(original, yamlKey, merged);
        } else {
          afterSet = fm.updateProperty(original, yamlKey, serialized);
        }
        // A no-op (the property already holds this value, serialised the same
        // way) is NOT a modification: the file stays byte-identical, nothing is
        // written and exo__Asset_updatedAt is left untouched — the same
        // semantics as `remove-property` of an absent key and the executor's
        // stampUpdatedAt. Compared against ORIGINAL (before any stamp): the
        // stamp itself would always differ.
        const changed = afterSet !== original;
        let updated = afterSet;
        let updatedAt: string | undefined;
        if (changed) {
          const now = options.frozenClock
            ? new Date(options.frozenClock)
            : new Date();
          const timezone = options.timezone ?? DEFAULT_TIMEZONE;
          updatedAt = stampTimestamp(now, timezone);
          updated = fm.updateProperty(afterSet, UPDATED_AT_KEY, updatedAt);
        }

        // Issue #3848 — co-location re-validation for an isDefinedBy repoint.
        // The repoint itself succeeds; we WARN (non-fatal) when the file was not
        // physically moved under the new anchor's ontology folder, pointing at
        // `apply repair-folder` (which reads the just-written isDefinedBy). The
        // clean workflow is: set-property (repoint) → apply repair-folder (move).
        let coLocationWarning: string | undefined;
        if (property === ISDEFINEDBY_KEY) {
          const anchorRef = Array.isArray(value) ? value[0] : value;
          const coFolder = await resolveCoLocationFolder(
            new NodeFsAdapter(vaultPath),
            anchorRef,
          );
          if (coFolder !== null) {
            const currentDir = dirname(vaultRelative);
            const normCurrent = currentDir === "." ? "" : currentDir;
            if (normCurrent !== coFolder) {
              coLocationWarning =
                `⚠ co-location: exo__Asset_isDefinedBy now points at "${coFolder || "<vault root>"}" ` +
                `but the file is in "${normCurrent || "<vault root>"}". Move it to match:  ` +
                `exocortex apply repair-folder ${vaultRelative} --vault <v>`;
            }
          }
        }

        if (options.dryRun) {
          process.stderr.write(
            `--- DRY RUN PREVIEW ---\n${updated}\n--- END PREVIEW ---\n`,
          );
        } else if (changed) {
          writeFileSync(targetPath, updated, "utf-8");
        }
        if (!changed) {
          process.stderr.write(
            `ℹ no change: "${property}" already has this value — exo__Asset_updatedAt untouched\n`,
          );
        }
        if (coLocationWarning) {
          process.stderr.write(coLocationWarning + "\n");
        }

        // `changed` + the OPTIONAL `updatedAt` mirror remove-property's echo: on
        // a no-op there is no stamp to report, so the field is omitted.
        const output = {
          path: vaultRelative,
          property,
          value,
          ...(append ? { append: true } : {}),
          changed,
          ...(updatedAt ? { updatedAt } : {}),
          ...(coLocationWarning ? { coLocationWarning: true } : {}),
        };
        process.stdout.write(JSON.stringify(output) + "\n");

        // ⛔ NO process.exit(0) here — the process must end naturally so stderr
        // DRAINS. `process.exit` does not wait for an asynchronous write to flush,
        // and stderr is asynchronous whenever it is a PIPE, which is exactly how a
        // `--dry-run` preview is read (`| less`, `| head`, captured by a wrapper).
        // The preview is UNBOUNDED — it is the whole rebuilt document — so it is
        // cut at the pipe buffer, and the tail never arrives. Measured on the built
        // bundle with a 605 686-byte asset: to a FILE 605 729 bytes arrived, through
        // a PIPE only 65 536 (8/8 runs, merged tree with the exit re-added) — the
        // fixture's tail marker absent, ≈89 % lost.
        // ⛔ The BYTE COUNT is not a property of this command: the same source cut at
        // 73 728 on the pre-#4444 bundle. What is stable is the MECHANISM — the write
        // stops at whatever the pipe buffer accepted before the exit landed — so cite
        // the mechanism, not the number. (An earlier revision of this comment claimed
        // 65 714 / 89.2 %, a figure the #4444 PR itself had already retracted as a
        // shell artefact; corrected after review.)
        // `--dry-run` exists to be READ BEFORE
        // APPLYING, so a truncated preview is a decision surface that lies: the
        // operator sees a document ending at the buffer and concludes the asset is
        // shorter than it is (dry-run-preview-not-real-output).
        //
        // Nothing here holds the event loop open — the only I/O is synchronous
        // (readFileSync / writeFileSync) — so falling off the end of the action is
        // both sufficient and correct, and the exit code stays 0. Measured per
        // path in dryrun-4444-pipe.harness.ts, which also locks that the exit is
        // gone (jest CANNOT see this: its axes mock process.stderr.write and
        // process.exit, so no pipe and no flush is ever exercised —
        // integration-test-revert-verify §A66).
      } catch (error) {
        ErrorHandler.handle(error as Error);
      }
    });
}
