import { readFile } from "fs/promises";
import { relative, join } from "path";
import * as glob from "glob";
import * as yaml from "js-yaml";

/**
 * One indexed markdown asset: its root-relative path and parsed frontmatter.
 *
 * Structural mirror of `IndexedAsset` in the CLI's `CachingNodeFsAdapter` — the
 * shape `loadRequirements` consumed before this tool was extracted out of
 * `@kitelev/exocortex-cli` (RFC 7c7859d1 W-req). Only the two fields the audit
 * actually reads are kept; the adapter's UID/basename indexes served
 * `findReferencedFile`, which the audit never calls.
 */
export interface MarkdownAsset {
  path: string;
  metadata: Record<string, unknown>;
  /**
   * The document text after the frontmatter fence — present ONLY when the scan
   * was asked for it (`{ withBody: true }`, the OpenSpec build reads scenario
   * blocks from it). The audit never asks, so its assets keep the historical
   * two-field shape.
   */
  body?: string;
}

/** Options of {@link scanMarkdownAssets}. */
export interface ScanOptions {
  /** Keep each asset's body (text after the frontmatter fence). Default false. */
  withBody?: boolean;
}

/**
 * A markdown file the walk could NOT classify — it was found on disk but its
 * frontmatter never reached the audit.
 *
 * A requirement whose frontmatter cannot be read or parsed is **broken**, not
 * absent; skipping it silently makes it indistinguishable from a requirement
 * that never existed (issue #4066, second road to the same silence). Reporting
 * the drop is what lets the caller refuse instead of guess.
 */
export interface DroppedAsset {
  path: string;
  /** Why the asset never made it into the corpus (human-readable, printed verbatim). */
  reason: string;
}

/** Result of one disk pass: the classified assets plus the ones that were dropped. */
export interface MarkdownScan {
  assets: MarkdownAsset[];
  dropped: DroppedAsset[];
}

/** The `---`-fenced frontmatter mapping at the very start of a document. */
const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---/;

/**
 * Tolerantly parse a YAML frontmatter block.
 *
 * ⚠ **Deliberate copy** of `parseYamlFrontmatterTolerant`
 * (`packages/core/src/utilities/parseYamlFrontmatter.ts`, #3800). Duplicated
 * rather than imported so this tool stays self-contained: the
 * `requirements-trace` CI job runs it directly (no core/services/CLI build),
 * which is the whole point of the extraction. The behaviour is pinned by the
 * duplicate-key test in `tests/unit/assets.test.ts` — if the core helper ever
 * changes, that test documents what this copy guarantees.
 *
 * A bare `yaml.load` throws on a **duplicated mapping key**, which would make
 * the whole asset collapse to `{}` at read time (a requirement would silently
 * vanish from the audit). The strict parse is kept for the common (well-formed)
 * case — byte-for-byte unaffected — and only a throw retries with
 * `{ json: true }` (js-yaml's JSON-compatibility mode: duplicate keys resolve
 * last-wins instead of throwing).
 */
export function parseYamlFrontmatterTolerant(
  yamlBlock: string,
  context?: string,
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = yaml.load(yamlBlock, { schema: yaml.YAML11_SCHEMA });
  } catch (strictError) {
    try {
      parsed = yaml.load(yamlBlock, { json: true, schema: yaml.YAML11_SCHEMA });
    } catch {
      // Not a mere duplicate-key issue — genuinely malformed. Preserve the
      // historical throw→null/`{}` fallback rather than crash the caller.
      return null;
    }
    const detail =
      strictError instanceof Error
        ? strictError.message.split("\n")[0]
        : String(strictError);
    console.warn(
      `[frontmatter] tolerant-parsed malformed YAML${
        context ? ` (${context})` : ""
      } — resolving last-wins: ${detail}`,
    );
  }
  return typeof parsed === "object" && parsed !== null
    ? (parsed as Record<string, unknown>)
    : null;
}

/** Extract the `---`-fenced frontmatter mapping from a markdown document. */
export function extractFrontmatter(
  content: string,
  context?: string,
): Record<string, unknown> {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) return {};
  return parseYamlFrontmatterTolerant(match[1], context) ?? {};
}

/**
 * Walk a directory tree and return every markdown file with its parsed
 * frontmatter — one disk pass, root-relative paths.
 *
 * Mirrors `NodeFsAdapter.getMarkdownFiles` + `extractFrontmatter` (the pair
 * behind `CachingNodeFsAdapter.indexedAssets()`): the same recursive markdown
 * glob with `nodir`, so dot-directories (`.git/`) are excluded by glob's default
 * `dot: false`, and vendored trees are filtered by the caller
 * (`loadRequirements` skips `node_modules` / `.git` path segments).
 *
 * Two DELIBERATE divergences from the adapter, both verdict-neutral:
 *
 *  1. The result is **sorted**. The adapter returned raw glob order, so findings
 *     came out in an unspecified order; sorting makes the report stable
 *     run-to-run (`scanTestTags` already sorts its file list for the same
 *     reason). Set-equality with the adapter's output is unaffected — only the
 *     order within `orphans` / `floorViolations` / … changes.
 *  2. A file that cannot be read (or whose frontmatter fence does not parse) is
 *     **reported as dropped** instead of being pushed with `{}` metadata. The
 *     asset list stays verdict-equivalent — the sole consumer
 *     (`loadRequirements`) drops any asset whose `req__Requirement_status` is
 *     undefined, which a `{}` asset always is — but the drop is no longer
 *     silent: a requirement that cannot be read is broken, not absent, and the
 *     caller can refuse rather than under-count (issue #4066).
 *
 * A file with NO frontmatter fence at all is NOT a drop — that is an ordinary
 * markdown document (a README next to the assets), and it keeps its historical
 * `{}` entry.
 */
export async function scanMarkdownAssets(
  rootPath: string,
  options: ScanOptions = {},
): Promise<MarkdownScan> {
  const files = await glob.glob(join(rootPath, "**/*.md"), { nodir: true });
  files.sort();

  const assets: MarkdownAsset[] = [];
  const dropped: DroppedAsset[] = [];
  for (const abs of files) {
    const rel = relative(rootPath, abs);
    let content: string;
    try {
      content = await readFile(abs, "utf-8");
    } catch (error) {
      dropped.push({
        path: rel,
        reason: `could not be read (${
          error instanceof Error ? error.message.split("\n")[0] : String(error)
        })`,
      });
      continue;
    }
    const match = FRONTMATTER_RE.exec(content);
    if (match === null) {
      // No fence — an ordinary markdown document, not a broken asset.
      assets.push(
        options.withBody
          ? { path: rel, metadata: {}, body: content }
          : { path: rel, metadata: {} },
      );
      continue;
    }
    const metadata = parseYamlFrontmatterTolerant(match[1], rel);
    if (metadata === null) {
      dropped.push({
        path: rel,
        reason:
          "has a frontmatter fence whose YAML does not parse (even in tolerant mode)",
      });
      continue;
    }
    assets.push(
      options.withBody
        ? { path: rel, metadata, body: content.slice(match[0].length) }
        : { path: rel, metadata },
    );
  }
  return { assets, dropped };
}

/**
 * The assets-only view of {@link scanMarkdownAssets}.
 *
 * Kept as the historical entry point: callers that only classify assets (and
 * every test that pins the walk's ordering / dot-dir / no-frontmatter
 * behaviour) are unaffected by the drop-reporting added for issue #4066.
 */
export async function loadMarkdownAssets(
  rootPath: string,
): Promise<MarkdownAsset[]> {
  return (await scanMarkdownAssets(rootPath)).assets;
}
