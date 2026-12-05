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
  parseYamlFrontmatterTolerant,
  isUnquotedWikilink,
  quoteYamlString,
  matchFrontmatterBlock,
} from "@kitelev/exocortex-core";
import { NodeFsAdapter } from "../adapters/NodeFsAdapter.js";
import { WikilinkValidator } from "../services/WikilinkValidator.js";
import { PropertyNameValidator } from "../services/PropertyNameValidator.js";
import { ErrorHandler } from "../utils/ErrorHandler.js";
import { ExitCodes } from "../utils/ExitCodes.js";
import { guardStdioAgainstClosedReader } from "../utils/stdioClosedReader.js";
import {
  CLIError,
  VaultNotFoundError,
  InvalidArgumentsError,
} from "../utils/errors/index.js";
import { ErrorCode } from "../responses/index.js";
import { resolveCoLocationFolder } from "../executors/folderRepairHelpers.js";
import { assertIsDefinedByIsOntology } from "./isDefinedByRangeGuard.js";
import { assertReferenceValues } from "./referenceValueGuard.js";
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
function assertNonEmptyValue(
  property: string,
  value: unknown,
  removing = false,
  appending = false,
): void {
  const form = emptyPropertyValueForm(value);
  if (form === undefined) return;
  // ems__Bug 230bd5d6 (review, MEDIUM-1) — on `--remove-value` the value is an
  // IDENTITY of a stored item, compared RAW (`listItemIdentity`): `--value '""'`
  // there names an item that IS the two-character string `""`, it writes
  // nothing. Refusing it would leave that item removable by no `--remove-value`
  // form at all (base removed it). Only the quoted-empty form is exempt — the
  // plain empty string is still refused on this path, as before the bug.
  if (removing && typeof value === "string" && value !== "") return;
  // ems__Bug 9519c786 — a POPULATED array on `--remove-value` / `--append`
  // already has its own refusal below (`SetPropertyListRefusal`: "removes ONE
  // value" / "adds ONE value", exit 1); the new empty-item branch must not take
  // that message over (review, MEDIUM-1). `[]` stays refused here, as before.
  if ((removing || appending) && Array.isArray(value) && value.length > 0) return;
  throw new Error(
    `Refusing to set "${property}" to an EMPTY value — ${form} ` +
      `rather than clearing the property. To delete it use:  exocortex remove-property <path> --property ${property} --vault <v>`,
  );
}

/**
 * The refusals of req 0aaee5d2-d0ab-4bb3-8cae-4a8189187352 carry an EXPLICIT
 * exit code (1, GENERAL_ERROR — the code of the EMPTY-value refusal).
 *
 * ⛔ Not a plain `Error`: `ErrorHandler` would then pick the exit code by
 * SUBSTRING of the message (`classifyMessage`), and the message embeds the
 * PROPERTY NAME — a property whose name holds "transition", "modified" or
 * "Invalid" would exit 6 / 7 / 2 for the very same refusal (gate-2 review).
 */
class SetPropertyListRefusal extends CLIError {
  readonly exitCode = ExitCodes.GENERAL_ERROR;
  readonly errorCode = ErrorCode.INTERNAL_UNKNOWN;
  readonly guidance = "";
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
 * requirement locks that COMPOSITION (not the phrasing).
 */
function assertNotScalarOverList(
  property: string,
  value: unknown,
  onDisk: unknown,
): void {
  if (Array.isArray(value)) return;
  if (!Array.isArray(onDisk) || onDisk.length === 0) return;
  const n = onDisk.length;
  throw new SetPropertyListRefusal(
    `Refusing to replace a list with a scalar: "${property}" has ${n} value${n === 1 ? "" : "s"} on disk. ` +
      `Use --append to add one value, or --input with a JSON array to replace the whole list.`,
  );
}

/**
 * Fail-closed cross-check of the on-disk FORM (req 0aaee5d2, gate-2 review
 * HIGH): `parseObject` is a line-based reader and does not see every valid YAML
 * list as one — items indented three or four spaces, a comment on the key line,
 * a flow list with a trailing comment, a blank line between the key and its
 * items, an anchor, a nested mapping. For those it reports a scalar, an empty
 * list or a different count, and both the scalar refusal and `--append` would
 * then act on a value that is not what is on disk (`--append` rewrote the whole
 * list from what it believed, erasing the rest).
 *
 * So, before any scalar write or `--append`, the value is read once more by the
 * REAL YAML parser (`parseYamlFrontmatterTolerant`, the reader the graph uses):
 * when YAML sees a list or a mapping under the key and `parseObject` does not
 * see the same list (an array of the same length), the command refuses. An
 * `--input` array is the way out on purpose — it replaces the value whole and
 * does not depend on reading the old one. A `Date` is a scalar (YAML 1.1 types
 * an ISO timestamp), not a mapping. An unparseable block gives no YAML reading
 * and is left to the paths it took before.
 *
 * Measured on live data 2026-12-03: none found — the refusal guards the
 * layout, it does not hit today's values.
 *
 * ⛔ One exception, an UNQUOTED wikilink scalar (`key: [[uid]]`): YAML reads it
 * as a nested flow list, the line reader as the string it was meant to be.
 * Before this check a scalar write over it went through and repaired the form
 * (the value is written quoted), and requirement §6 keeps "a scalar over a
 * scalar as before" — so that one shape is not cross-checked (gate-2 round 3).
 */
function assertYamlAgreesWithReader(
  property: string,
  original: string,
  yamlKey: string,
  onDisk: unknown,
): void {
  if (typeof onDisk === "string" && isUnquotedWikilink(onDisk)) return;
  const block = matchFrontmatterBlock(original);
  if (!block) return;
  const yamlValue = parseYamlFrontmatterTolerant(block.body)?.[yamlKey];
  const isList = Array.isArray(yamlValue);
  const isMapping =
    !isList &&
    typeof yamlValue === "object" &&
    yamlValue !== null &&
    !(yamlValue instanceof Date);
  if (!isList && !isMapping) return;
  if (
    isList &&
    Array.isArray(onDisk) &&
    onDisk.length === (yamlValue as unknown[]).length
  ) {
    return;
  }
  if (!isList) {
    throw new SetPropertyListRefusal(
      `Refusing to write "${property}": on disk it is a mapping, which this command does not edit. ` +
        `Remove it first with: exocortex remove-property <path> --property ${property} --vault <v>`,
    );
  }
  throw new SetPropertyListRefusal(
    `Refusing to write "${property}": on disk it is a list of ${(yamlValue as unknown[]).length} in a layout this command does not edit item by item ` +
      `(indentation, a comment, a blank line or an anchor). ` +
      `Use --input with a JSON array to replace the whole value.`,
  );
}

/**
 * `--append` refuses when the key stands MORE THAN ONCE at the top of the
 * frontmatter block (gate-2 round 3, MEDIUM): the line insertion cannot pick
 * an occurrence, and the whole-list fallback (`updateProperty`) writes into
 * the FIRST one while the graph (tolerant YAML parse, last wins) reads the
 * LAST — `K: [a]` … `K: [b, c]` + `--append NEW` lost `a` and changed nothing
 * the graph sees, at exit 0. A plain scalar write over a duplicated key keeps
 * its previous behaviour (outside this requirement).
 */
function assertKeyNotDuplicated(
  property: string,
  original: string,
  yamlKey: string,
  action: "append to" | "remove a value from" = "append to",
): void {
  const block = matchFrontmatterBlock(original);
  if (!block) return;
  const count = block.body
    .split(/\r\n|\r|\n/)
    .filter((line) => line.startsWith(`${yamlKey}:`)).length;
  if (count <= 1) return;
  throw new SetPropertyListRefusal(
    `Refusing to ${action} "${property}": the key "${yamlKey}" appears ${count} times in the frontmatter, so it is not clear which one to ${action === "append to" ? "extend" : "edit"}. ` +
      `Remove the duplicate key first.`,
  );
}

/**
 * `--append` (req 0aaee5d2) — the item list after appending ONE value, with the
 * semantics of the `property_append` grounding step:
 * - property absent, or an empty list on disk → a list of one;
 * - a scalar on disk → it becomes the first item (a block scalar re-indented
 *   to stand as a list item, issue #4379), the new value the second;
 * - the value already in the list (by the core list-item identity: a link with
 *   an alias is the same item as the bare link) → `null`, i.e. a no-op.
 *
 * Existing items are returned RAW, exactly as they sit on disk. The new item
 * is `serialized` — the form an array element of a plain `set-property` gets
 * (per-property quoting rule and declared range). Whether the result is
 * written whole or as ONE inserted line is decided by the caller
 * ({@link insertBlockListItem}).
 */
function appendedList(onDisk: unknown, serialized: unknown): unknown[] | null {
  const existing: string[] = Array.isArray(onDisk)
    ? (onDisk as string[])
    : onDisk !== undefined
      ? [
          // An unquoted `[[uid]]` scalar would stand as `- [[uid]]`, a nested
          // flow list in YAML: it becomes a quoted item instead (gate-2 round 3).
          isUnquotedWikilink(String(onDisk))
            ? quoteYamlString(String(onDisk))
            : blockScalarAsSequenceItem(String(onDisk)),
        ]
      : [];
  const identityOf = (raw: string): string =>
    listItemIdentity(decodeYamlSequenceItem(raw));
  const added = identityOf(String(serialized));
  if (existing.some((item) => identityOf(item) === added)) return null;
  return [...existing, serialized];
}

/**
 * `--append` onto a non-empty BLOCK list: insert ONE line `<indent>- <item>`
 * after the last line the list owns, and leave every other byte of the file
 * as it is (req 0aaee5d2, gate-2 review MEDIUM). A whole-list rewrite through
 * `updateProperty` re-serialises the items and drops comment lines and blank
 * lines inside the list — live data carries comment lines inside `aliases`
 * lists.
 *
 * Ownership mirrors `parseObject`: after the `key:` line, an item line
 * (`^ {0,2}- `), an indented line (continuation of a multi-line item or a
 * comment) and a blank line followed by one of those belong to the list. The
 * new item takes the dash indentation of the last item line and the line
 * ending of the block. Returns `null` when the shape is not that (no block
 * list under a single top-level `key:` line) — the caller then writes the
 * list whole, which is exact for an absent key, an empty list, a scalar and a
 * flow list (none of them can carry a comment inside, the YAML cross-check
 * having refused the layouts that could).
 */
function insertBlockListItem(
  original: string,
  yamlKey: string,
  item: string,
): string | null {
  const block = matchFrontmatterBlock(original);
  if (!block || block.body === "") return null;
  // The body starts right after the opening fence (`---` + its line ending).
  const bodyOffset = original.indexOf(block.body, block.blockStart);
  if (bodyOffset < 0 || bodyOffset > block.blockStart + 5) return null;

  const lines: { text: string; eol: string; end: number }[] = [];
  const re = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block.body)) !== null) {
    lines.push({ text: m[1], eol: m[2], end: re.lastIndex });
    if (m[2] === "") break;
  }

  const keyLine = (t: string): boolean => t.startsWith(`${yamlKey}:`);
  const keyIdx = lines.findIndex((l) => keyLine(l.text));
  if (keyIdx < 0 || lines.filter((l) => keyLine(l.text)).length !== 1) {
    return null;
  }
  if (lines[keyIdx].text.slice(yamlKey.length + 1).trim() !== "") return null;

  let lastOwned = -1;
  let dashIndent: string | null = null;
  for (let j = keyIdx + 1; j < lines.length; j++) {
    const t = lines[j].text;
    const dash = /^( {0,2})- /.exec(t);
    if (dash) {
      lastOwned = j;
      dashIndent = dash[1];
      continue;
    }
    if (t.trim() === "") continue;
    if (/^[ \t]/.test(t)) {
      lastOwned = j;
      continue;
    }
    break;
  }
  if (dashIndent === null || lastOwned < 0) return null;

  const newLine = `${dashIndent}- ${item}`;
  const after = lines[lastOwned];
  const firstEol = lines.find((l) => l.eol !== "")?.eol ?? "\n";
  const insertion = after.eol !== "" ? `${newLine}${after.eol}` : `${firstEol}${newLine}`;
  const at = bodyOffset + after.end;
  return original.slice(0, at) + insertion + original.slice(at);
}

/**
 * `--remove-value` (req d6469d12-35af-4ec7-ac96-a8f9c56614ea, RFC c9ba1882
 * step 2) refuses when the value is not on disk: exit 1, file untouched. The
 * message names the property and the number of values on disk; when the value
 * is a bare id and the list holds it as a LINK, it says so (the identity is the
 * one `--append` uses: a bare id and `[[id]]` are different values).
 */
function refuseValueNotPresent(
  property: string,
  value: string,
  items: string[],
): never {
  const n = items.length;
  const asLink = listItemIdentity(`[[${value}]]`);
  const hint =
    !value.startsWith("[[") &&
    items.some(
      (raw) => listItemIdentity(decodeYamlSequenceItem(raw)) === asLink,
    )
      ? ` It is there as a link: use --value "[[${value}]]".`
      : "";
  throw new SetPropertyListRefusal(
    `Refusing to remove a value that is not there: "${property}" has ${n} value${n === 1 ? "" : "s"} on disk, none of them ${JSON.stringify(value)}.${hint}`,
  );
}

/** The header of a YAML block scalar (`|`, `>-`, `|2+` …) — the same pattern
 * as core `YAML_BLOCK_SCALAR_HEADER`, which the core index does not export. */
const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[1-9][-+]?|[-+][1-9]?)?$/;

/**
 * `--remove-value` on a non-empty BLOCK list: drop the lines of the items whose
 * index is in `drop` (the item line `- …` and the lines it owns), and leave
 * every other byte of the file as it is — other items, comment lines and blank
 * lines inside the list included (req d6469d12).
 *
 * Ownership mirrors `FrontmatterService.parseObject`: an item line
 * (`^ {0,2}- `) opens an item; an indented line continues it, a comment line
 * (`  # …`) belongs to no item unless the item is a block scalar (there `#` is
 * text); a blank line belongs to the item only when an owned line follows it.
 *
 * ⛤ The result is CHECKED, not trusted: the line reader must read exactly
 * `kept` under the key and every other key as before. Any disagreement (or a
 * shape this walk does not handle) returns `null`, and the caller writes the
 * kept items whole through `updateProperty`, which drops comment lines inside
 * the list. ⛔ That whole write is NOT exact on every layout (a column-0 list
 * with multi-line items comes out unparseable) — both paths are read back by
 * YAML in {@link assertRemovalReadsBack}.
 */
function removeBlockListItems(
  original: string,
  fm: FrontmatterService,
  yamlKey: string,
  drop: Set<number>,
  kept: string[],
): string | null {
  const block = matchFrontmatterBlock(original);
  if (!block || block.body === "") return null;
  const bodyOffset = original.indexOf(block.body, block.blockStart);
  if (bodyOffset < 0 || bodyOffset > block.blockStart + 5) return null;

  const lines: { text: string; eol: string }[] = [];
  const re = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block.body)) !== null) {
    lines.push({ text: m[1], eol: m[2] });
    if (m[2] === "") break;
  }

  const keyLine = (t: string): boolean => t.startsWith(`${yamlKey}:`);
  const keyIdx = lines.findIndex((l) => keyLine(l.text));
  if (keyIdx < 0 || lines.filter((l) => keyLine(l.text)).length !== 1) {
    return null;
  }
  if (lines[keyIdx].text.slice(yamlKey.length + 1).trim() !== "") return null;

  // owner[j] = index of the item that owns line j (or -1).
  const owner = new Map<number, number>();
  let item = -1;
  let blockScalarItem = false;
  let pending: number[] = [];
  for (let j = keyIdx + 1; j < lines.length; j++) {
    const t = lines[j].text;
    const dash = /^ {0,2}- (.*)$/.exec(t);
    if (dash) {
      item += 1;
      owner.set(j, item);
      blockScalarItem = BLOCK_SCALAR_HEADER_RE.test(dash[1].trim());
      pending = [];
      continue;
    }
    if (t.trim() === "") {
      if (item >= 0) pending.push(j);
      continue;
    }
    if (!blockScalarItem && /^[ \t]+#/.test(t)) {
      pending = [];
      continue;
    }
    if (item >= 0 && /^[ \t]/.test(t)) {
      for (const b of pending) owner.set(b, item);
      pending = [];
      owner.set(j, item);
      continue;
    }
    break;
  }
  if (item + 1 !== kept.length + drop.size) return null;

  const last = lines.length - 1;
  const out = lines.filter((_, j) => {
    const o = owner.get(j);
    return o === undefined || !drop.has(o);
  });
  // The body's last line carries no line ending; if it was dropped, the new
  // last line must not carry one either.
  if (out.length > 0 && out[out.length - 1] !== lines[last]) {
    out[out.length - 1] = { ...out[out.length - 1], eol: "" };
  }
  const body = out.map((l) => l.text + l.eol).join("");
  const result =
    original.slice(0, bodyOffset) +
    body +
    original.slice(bodyOffset + block.body.length);

  const before = fm.parseObject(original) ?? {};
  const after = fm.parseObject(result) ?? {};
  const same = (a: unknown, b: unknown): boolean =>
    JSON.stringify(a) === JSON.stringify(b);
  if (!same(after[yamlKey], kept)) return null;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    if (k !== yamlKey && !same(before[k], after[k])) return null;
  }
  return result;
}

/** `--remove-value` removed the whole key (last value, or an equal scalar). */
const KEY_REMOVED = Symbol("key removed");

/** The list-item identity of a RAW item as `parseObject` carries it (core
 * `decodeYamlSequenceItem` + `listItemIdentity`, the identity `--append`
 * dedups by). */
function rawItemIdentity(raw: string): string {
  return listItemIdentity(decodeYamlSequenceItem(raw));
}

/**
 * `--remove-value` (req d6469d12): the content after removing every item whose
 * list-item identity (core `decodeYamlSequenceItem` + `listItemIdentity`, the
 * identity `--append` dedups by) equals the value's. Returns the new content
 * and the number of items removed; refuses (exit 1, nothing written) when the
 * value is not on disk. The last value gone, or a scalar equal to the value ⇒
 * the key is removed whole, like `remove-property`.
 */
function contentWithoutValue(
  original: string,
  fm: FrontmatterService,
  property: string,
  yamlKey: string,
  onDisk: unknown,
  value: string,
): { content: string; removed: number; keyRemoved: boolean } {
  const target = listItemIdentity(value);
  const identityOf = rawItemIdentity;

  if (onDisk === undefined || onDisk === "") {
    refuseValueNotPresent(property, value, []);
  }
  if (!Array.isArray(onDisk)) {
    const raw = String(onDisk);
    const asItem = isUnquotedWikilink(raw)
      ? quoteYamlString(raw)
      : blockScalarAsSequenceItem(raw);
    if (identityOf(asItem) !== target) {
      refuseValueNotPresent(property, value, [asItem]);
    }
    const content = fm.removeProperty(original, yamlKey);
    assertRemovalReadsBack(property, original, content, yamlKey, KEY_REMOVED);
    return { content, removed: 1, keyRemoved: true };
  }

  const items = onDisk as string[];
  const drop = new Set<number>();
  items.forEach((raw, i) => {
    if (identityOf(raw) === target) drop.add(i);
  });
  if (drop.size === 0) refuseValueNotPresent(property, value, items);
  const kept = items.filter((_, i) => !drop.has(i));
  if (kept.length === 0) {
    const content = fm.removeProperty(original, yamlKey);
    assertRemovalReadsBack(property, original, content, yamlKey, KEY_REMOVED);
    return { content, removed: drop.size, keyRemoved: true };
  }
  const content =
    removeBlockListItems(original, fm, yamlKey, drop, kept) ??
    fm.updateProperty(original, yamlKey, kept);
  assertRemovalReadsBack(property, original, content, yamlKey, drop);
  return { content, removed: drop.size, keyRemoved: false };
}

/**
 * The result of `--remove-value` is read back by the REAL YAML parser (the
 * reader the graph uses) before anything is written (req d6469d12, gate-2
 * review HIGH): under the key YAML must read exactly the values it read before
 * minus the removed ones — or no key at all when the whole key was removed
 * (last value, an equal scalar; gate-2 round 2) — and every other key as
 * before. Otherwise the command refuses (exit 1, nothing written).
 *
 * ⛤ Why the line-reader check in `removeBlockListItems` is not enough: it
 * guards only the line edit, and it uses the reader that YAML disagrees with.
 * The whole-list write (`updateProperty`) re-indents item lines but not their
 * continuation lines, so a list written with its dash in column 0 and a
 * multi-line item came out as text YAML no longer parses — at exit 0. A YAML
 * anchor (`- &x foo` / `- *x`) removed with its value left a dangling alias the
 * line reader cannot see. Neither layout is on live data (measured 03.12);
 * the check makes both a refusal instead of a corruption.
 *
 * Original frontmatter YAML cannot parse ⇒ no YAML reading to compare with,
 * and the line reader's result stands (the same fail-open as the cross-check).
 */
function assertRemovalReadsBack(
  property: string,
  original: string,
  result: string,
  yamlKey: string,
  drop: Set<number> | typeof KEY_REMOVED,
): void {
  const before = (() => {
    const block = matchFrontmatterBlock(original);
    return block ? parseYamlFrontmatterTolerant(block.body) : null;
  })();
  if (!before) return;
  if (drop !== KEY_REMOVED && !Array.isArray(before[yamlKey])) return;
  const afterBlock = matchFrontmatterBlock(result);
  const after = afterBlock
    ? parseYamlFrontmatterTolerant(afterBlock.body)
    : null;
  const same = (a: unknown, b: unknown): boolean =>
    JSON.stringify(a) === JSON.stringify(b);
  const keyRight =
    drop === KEY_REMOVED
      ? after !== null && !(yamlKey in after)
      : same(
          after?.[yamlKey],
          (before[yamlKey] as unknown[]).filter((_, i) => !drop.has(i)),
        );
  // Other keys must read as before. ⛔ No exemption for a legacy spelling that
  // `removeProperty` drops with the canonical key (req 960d7a3f): the only
  // legacy pair in core (`archived`) is a guarded property, refused before this
  // point, so such an exemption could not be reached nor proven (gate-2 round 3).
  // A future unguarded legacy pair would be refused here — the safe side.
  const keys = new Set([
    ...Object.keys(before),
    ...Object.keys(after ?? {}),
  ]);
  const othersKept = [...keys].every(
    (k) => k === yamlKey || same(before[k], after?.[k]),
  );
  if (after && keyRight && othersKept) return;
  throw new SetPropertyListRefusal(
    `Refusing to remove the value from "${property}": after the edit YAML would not read the frontmatter as expected ` +
      `(the other values of "${property}" and every other key unchanged). ` +
      `Replace the value whole instead: --input with a JSON array (without --remove-value), or remove-property.`,
  );
}

interface SetPropertyOptions {
  vault: string;
  input?: string;
  property?: string;
  value?: string;
  append?: boolean;
  removeValue?: boolean;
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
  removeValue: boolean;
} {
  const resolved = resolvePropertyValueAndAppend(options);
  const removeValue = options.removeValue === true;
  // req d6469d12 — the two list edits are opposite operations: refused
  // together (exit 1, before any write), whichever door set `append`.
  if (removeValue && resolved.append) {
    throw new SetPropertyListRefusal(
      `Pass --append OR --remove-value, not both: one adds a value, the other removes one.`,
    );
  }
  return { ...resolved, removeValue };
}

function resolvePropertyValueAndAppend(options: SetPropertyOptions): {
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
    // req d6469d12 (gate-2 review MEDIUM): `--remove-value` is a FLAG only. A
    // `"removeValue"` key would otherwise be ignored like any unknown key and
    // the call would WRITE the value it was meant to remove.
    if ("removeValue" in obj) {
      throw new SetPropertyListRefusal(
        `--input does not take "removeValue": pass the --remove-value flag (it works with --input too).`,
      );
    }
    if ("append" in obj && typeof obj.append !== "boolean") {
      throw new SetPropertyListRefusal(
        `--input.append must be a boolean (true / false)`,
      );
    }
    return {
      property: property.trim(),
      value: obj.value,
      // The --append FLAG wins over `"append": false` in the JSON (req 0aaee5d2):
      // a caller that typed the flag asked for an append.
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
      "--remove-value",
      "Remove ONE value from the property (the value given with --value, or a scalar value in --input), leaving the other values as they are. Matched like --append (a link with an alias is the same value as the bare link). The last value removed removes the property. A value that is not there is refused (exit 1).",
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
          removeValue,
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
        // ⛤ `--remove-value` (req d6469d12) does NOT validate the name — the
        // delete side is inverted, as in `remove-property` (req 59220c17):
        // removing a value from an undeclared property is cleaning, and a typo
        // is bounded by construction (no value under it ⇒ refused, exit 1).
        if (!removeValue) {
          await propertyNameValidator.validate([property]);
        }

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
        assertNonEmptyValue(rawProperty, value, removeValue, append);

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
            throw new SetPropertyListRefusal(
              `--append adds ONE value; got an array for "${property}". To replace the whole list use --input with a JSON array (without --append).`,
            );
          }
        }
        if (append) {
          assertKeyNotDuplicated(property, original, yamlKey);
        }
        if (removeValue) {
          assertKeyNotDuplicated(
            property,
            original,
            yamlKey,
            "remove a value from",
          );
        }
        if (append || !Array.isArray(value)) {
          assertYamlAgreesWithReader(property, original, yamlKey, onDisk);
        }
        if (!append && !removeValue) {
          assertNotScalarOverList(property, value, onDisk);
        }

        // req d6469d12 — `--remove-value`: one value out, the others kept.
        // Computed HERE, with the other value checks and before any write, so a
        // value that is not there is refused on both doors and on --dry-run.
        let removal:
          | { content: string; removed: number; keyRemoved: boolean }
          | undefined;
        if (removeValue && Array.isArray(value)) {
          throw new SetPropertyListRefusal(
            `--remove-value removes ONE value; got an array for "${property}". To replace the whole list use --input with a JSON array (without --remove-value).`,
          );
        }
        if (removeValue) {
          removal = contentWithoutValue(
            original,
            fm,
            property,
            yamlKey,
            onDisk,
            String(value),
          );
        }

        // Wikilink existence validation — the CLI/Bash write path bypasses the
        // PreToolUse validate-wikilinks hook, so validate here like `create`.
        // Not on `--remove-value`: nothing is written, and removing a BROKEN link
        // is a legitimate clean-up (req d6469d12 §4).
        if (!options.skipWikilinkValidation && !removeValue) {
          const validator = new WikilinkValidator(new NodeFsAdapter(vaultPath));
          const values = Array.isArray(value) ? value : [value];
          for (const v of values) {
            if (typeof v === "string") {
              await validator.validateValue(v);
            }
          }
        }

        // Req a57f31cd — a value the graph would read as plain text is refused
        // on a REFERENCE property, on both doors, `--append` and array elements
        // included. Not on `--remove-value`: removing a stray literal is cleaning.
        if (!removeValue) {
          await assertReferenceValues(
            property,
            value,
            propertyNameValidator,
            "set-property",
          );
        }

        // RANGE guard for exo__Asset_isDefinedBy (ticket d8c3c86b). Placed after
        // the wikilink check (a dangling reference keeps ITS message) and before
        // any write, so a repoint onto a non-ontology is refused on every path —
        // `--property/--value` and `--input` alike, since both land here.
        if (property === ISDEFINEDBY_KEY && !removeValue) {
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
        let afterSet: string;
        if (removal !== undefined) {
          afterSet = removal.content;
        } else if (append) {
          const serialized = serializeForWrite(value, yamlKey, declaredRange);
          // A value already in the list is a no-op: the file is left as it is
          // (not even re-serialised — a flow list `[a, b]` would otherwise be
          // rewritten in block form by a write that changes nothing).
          const merged = appendedList(onDisk, serialized);
          if (merged === null) {
            afterSet = original;
          } else {
            // A non-empty block list gets ONE inserted line, every other byte
            // (comments and blank lines inside the list included) stays as it
            // is. Everything else — absent key, empty list, scalar, flow list —
            // is written whole from `merged`.
            const inserted =
              Array.isArray(onDisk) && onDisk.length > 0
                ? insertBlockListItem(original, yamlKey, String(serialized))
                : null;
            afterSet = inserted ?? fm.updateProperty(original, yamlKey, merged);
          }
        } else {
          const serialized = serializeForWrite(value, yamlKey, declaredRange);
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
        if (property === ISDEFINEDBY_KEY && !removeValue) {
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
          ...(removal !== undefined
            ? {
                removeValue: true,
                removed: removal.removed,
                propertyRemoved: removal.keyRemoved,
              }
            : {}),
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
