import type { CheckContext, CheckFinding } from "../types";
import { readUid } from "../frontmatterRefs";
import { bodyWikilinks, frontmatterWikilinks, splitNote } from "../wikilinks";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_PREFIX_RE =
  /^[0-9a-f]{8}(-[0-9a-f]{0,4}(-[0-9a-f]{0,4}(-[0-9a-f]{0,4}(-[0-9a-f]{0,11})?)?)?)?$/i;
const PREFIX_NAME_RE = /^[A-Za-z][A-Za-z0-9]*__[A-Za-z0-9_]+$/;
const EXTENSION_RE = /\.[A-Za-z0-9]{1,5}$/;
/** Markdown files read at once by the check (bounded I/O fan-out). */
const READ_CONCURRENCY = 32;

/**
 * Frontmatter keys whose wikilink values the check does not judge (req
 * 67c285cf, founder decision 04.12.2026). `exo__AssetSpace_providesNamespace`:
 * the assetspace registry describes EVERY assetspace, so the link to the
 * ontology a descriptor provides does not open in a vault that does not mount
 * that assetspace — by construction, not by mistake. The value is a registry
 * edge (which assetspace to mount to obtain a namespace), not a link to open by
 * a click. Exactly these keys, by exact name: the other
 * properties of the same descriptor and its body links are still judged.
 */
const EXCLUDED_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  "exo__AssetSpace_providesNamespace",
]);

/**
 * Kinds of a broken link — the finding names one, so the report can be read by
 * class (RFC dc99ef69 step 2: «находка называет вид»).
 */
export type BrokenLinkKind =
  | "named-differently" // a full uid declared by an asset whose file is named otherwise
  | "uuid" // a full uid no file and no asset of this vault carries
  | "uuid-prefix" // a truncated uid (8+ hex chars, shorter than a uid)
  | "label" // a label or alias of an asset of this vault, not a file name
  | "prefix-name" // `prefix__Name` that is neither a file nor a label of this vault
  | "bang" // a conditional `[[!anchor]]`
  | "path" // a path with `/` that no file path ends with
  | "attachment" // a file name with an extension that no file has
  | "empty" // `[[]]`-like: nothing before the anchor or the alias, no anchor
  | "text"; // anything else

/** The last path segment. */
function lastSegment(p: string): string {
  const slash = p.lastIndexOf("/");
  return slash === -1 ? p : p.slice(slash + 1);
}

/** A lower-cased path without a trailing `.md`. */
function stemLower(p: string): string {
  const l = p.toLowerCase();
  return l.endsWith(".md") ? l.slice(0, -3) : l;
}

/** Split `target#anchor|alias` (also the table-escaped `\|`) → target, anchor. */
export function splitLinkText(raw: string): { target: string; anchor: string | null } {
  let t = raw.split(/\\?\|/, 1)[0];
  let anchor: string | null = null;
  const hash = t.indexOf("#");
  if (hash !== -1) {
    anchor = t.slice(hash + 1);
    t = t.slice(0, hash);
  }
  t = t.trim().replace(/\\+$/, "").trim();
  return { target: t, anchor };
}

/** String labels of an asset: `exo__Asset_label` and every `aliases` entry. */
function labelsOf(fm: Readonly<Record<string, unknown>>): string[] {
  const out: string[] = [];
  const label = fm["exo__Asset_label"];
  if (typeof label === "string" && label.trim() !== "") out.push(label.trim());
  const aliases = fm["aliases"];
  const list = Array.isArray(aliases) ? aliases : aliases == null ? [] : [aliases];
  for (const a of list) {
    if (typeof a === "string" && a.trim() !== "") out.push(a.trim());
  }
  return out;
}

/**
 * The resolution rule — as Obsidian opens a link, case-insensitive, in THIS
 * vault only (a target that lives in another vault is broken — founder decision
 * 03.12.2026, RFC dc99ef69):
 * - a link with `/` resolves when a file path (without `.md`) equals it or ends
 *   with `/<link>`;
 * - otherwise it resolves when a note named `<link>.md` or a file named exactly
 *   `<link>` (an attachment, extension included) exists anywhere in the vault;
 * - a trailing `.md` of the link is ignored.
 */
class VaultNameIndex {
  private readonly noteNames = new Set<string>();
  private readonly fileNames = new Set<string>();
  private readonly pathsByLast = new Map<string, string[]>();

  constructor(files: readonly string[]) {
    for (const f of files) {
      const name = lastSegment(f).toLowerCase();
      this.fileNames.add(name);
      if (name.endsWith(".md")) this.noteNames.add(name.slice(0, -3));
      const stem = stemLower(f);
      const key = lastSegment(stem);
      const list = this.pathsByLast.get(key);
      if (list) list.push(stem);
      else this.pathsByLast.set(key, [stem]);
    }
  }

  resolves(target: string): boolean {
    const t = stemLower(target);
    if (t.includes("/")) {
      const candidates = this.pathsByLast.get(lastSegment(t)) ?? [];
      return candidates.some((p) => p === t || p.endsWith("/" + t));
    }
    return this.noteNames.has(t) || this.fileNames.has(t);
  }
}

/** Kind of a broken link target (the target is known not to resolve). */
function kindOf(
  target: string,
  declaredUids: ReadonlySet<string>,
  labels: ReadonlySet<string>,
): BrokenLinkKind {
  const t = target.toLowerCase();
  if (target === "") return "empty";
  if (target.startsWith("!")) return "bang";
  if (UUID_RE.test(target)) return declaredUids.has(t) ? "named-differently" : "uuid";
  if (UUID_PREFIX_RE.test(target) && target.length < 36) return "uuid-prefix";
  if (labels.has(t)) return "label";
  if (PREFIX_NAME_RE.test(target)) return "prefix-name";
  if (target.includes("/")) return "path";
  if (EXTENSION_RE.test(target)) return "attachment";
  return "text";
}

/** What one note contributes: its links (in order) and its identity (uid, labels). */
interface ParsedNote {
  readonly links: ReadonlyArray<{ raw: string; where: string }>;
  readonly uid: string | null;
  readonly labels: readonly string[];
}

/**
 * A copy of `s` that does not share memory with the note text. V8 keeps a
 * regexp capture or a parsed YAML string as a slice of its parent string, so a
 * kept link would keep the whole note text alive (review of PR #4672: ~248 MB
 * on a 75-thousand-note vault). Plain JS, no `Buffer` — it runs on mobile.
 */
function own(s: string): string {
  return JSON.parse(JSON.stringify(s)) as string;
}

/** Parse one note text: frontmatter links first, then body links. */
function parseNote(text: string): ParsedNote {
  const { frontmatter, body } = splitNote(text);
  const links: Array<{ raw: string; where: string }> = [];
  for (const { key, link } of frontmatterWikilinks(frontmatter)) {
    if (EXCLUDED_FRONTMATTER_KEYS.has(key)) continue; // req 67c285cf
    links.push({ raw: own(link), where: own(`frontmatter ${key}`) });
  }
  for (const link of bodyWikilinks(body)) links.push({ raw: own(link), where: "body" });
  const uid = readUid(frontmatter);
  return {
    links,
    uid: uid === null ? null : own(uid),
    labels: labelsOf(frontmatter).map(own),
  };
}

/**
 * Read and parse every markdown file, at most READ_CONCURRENCY at once. Each
 * text is parsed as soon as it is read and dropped — only the links stay in
 * memory, not the vault.
 */
async function parseAll(
  paths: readonly string[],
  read: (path: string) => Promise<string>,
): Promise<ParsedNote[]> {
  const out = new Array<ParsedNote>(paths.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < paths.length) {
      const i = next;
      next += 1;
      out[i] = parseNote(await read(paths[i]));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(READ_CONCURRENCY, paths.length) }, worker),
  );
  return out;
}

/**
 * broken-links check (RFC dc99ef69, step 2): every wikilink of every note —
 * body and frontmatter — must open a file of THIS vault, by the Obsidian rule
 * ({@link VaultNameIndex}). Red while at least one link is broken (founder
 * decision 03.12.2026: no ratchet, no baseline of debt).
 *
 * Not broken by construction: a link inside code or a comment, a wikilink in
 * prose of a property ({@link bodyWikilinks}, {@link frontmatterWikilinks}); a
 * link to a heading or a block of the same note (`[[#…]]`); a `prefix__Name`
 * that is the label or an alias of an asset of this vault (it resolves as a
 * class, RFC dc99ef69 step 2); a value of a frontmatter key in
 * {@link EXCLUDED_FRONTMATTER_KEYS} (req 67c285cf). An anchor or an alias after the target is cut
 * off — `[[<uid>#heading]]` to an existing file is not broken.
 *
 * Reads the note texts through `ctx.links` (CLI: the file system; plugin:
 * `vault.cachedRead`, desktop and mobile) — the extraction itself, frontmatter
 * included, is this core code over the note text on every surface, so a cold
 * metadata cache cannot hide frontmatter links. `ctx.assets` is not read.
 * Absent `ctx.links` → throws, so the runner reports the check FAIL-LOUD
 * instead of a silent pass.
 */
export async function brokenLinksCheck(ctx: CheckContext): Promise<CheckFinding[]> {
  const source = ctx.links;
  if (source === undefined) {
    throw new Error(
      "broken-links: this reader provides no file listing (ctx.links) — cannot resolve links",
    );
  }
  const files = source.listFiles();
  const index = new VaultNameIndex(files);

  const notes = files.filter((f) => f.toLowerCase().endsWith(".md")).sort();
  const parsed = await parseAll(notes, (p) => source.readMarkdown(p));

  const declaredUids = new Set<string>();
  const labels = new Set<string>();
  for (const note of parsed) {
    if (note.uid !== null) declaredUids.add(note.uid.toLowerCase());
    for (const l of note.labels) labels.add(l.toLowerCase());
  }

  const findings: CheckFinding[] = [];
  notes.forEach((path, i) => {
    for (const { raw, where } of parsed[i].links) {
      const { target, anchor } = splitLinkText(raw);
      if (target === "" && anchor !== null) continue; // [[#heading]] — this note
      if (target !== "" && index.resolves(target)) continue;
      if (PREFIX_NAME_RE.test(target) && labels.has(target.toLowerCase())) continue; // a class
      const kind = kindOf(target, declaredUids, labels);
      findings.push({
        path,
        kind,
        link: raw,
        message: `broken link [[${raw}]] (${kind}) in ${where}`,
      });
    }
  });
  return findings;
}
