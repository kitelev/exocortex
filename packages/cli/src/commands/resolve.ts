import { Command } from "commander";
import { existsSync, readdirSync } from "fs";
import { open } from "fs/promises";
import { resolve, join, basename, relative } from "path";
import {
  matchFrontmatterBlock,
  parseYamlFrontmatterTolerant,
} from "@kitelev/exocortex-core";
import { ErrorHandler, type OutputFormat } from "../utils/ErrorHandler.js";
import { VaultNotFoundError, InvalidArgumentsError } from "../utils/errors/index.js";
import { ResponseBuilder, ErrorCode, type ResolveResult } from "../responses/index.js";
import { ExitCodes } from "../utils/ExitCodes.js";

/** One resolved file, and the uid it is reported under. */
interface UuidMatch {
  absolutePath: string;
  /** From the file NAME when the name carries it, else the uid the asset declares. */
  uuid: string;
}

export interface ResolveOptions {
  vault: string;
  format: "uri" | "path" | "json";
  output?: OutputFormat;
  partial?: boolean;
}

/**
 * Creates the 'resolve' command for resolving UUIDs to file paths
 *
 * @returns Commander Command instance configured for UUID resolution
 *
 * @example
 * # Default: returns obsidian:// URI
 * exocortex resolve 3b584ede-e33c-4666-8a89-5d1506618452
 *
 * # Return absolute file path
 * exocortex resolve 3b584ede --format path
 *
 * # Return JSON with all formats
 * exocortex resolve 3b584ede --format json
 *
 * # Find all matches for partial UUID
 * exocortex resolve 3b58 --partial
 *
 * A file NAMED after the uid wins. When no file name carries it, the asset
 * whose frontmatter DECLARES it (`exo__Asset_uid`) is returned — a note with a
 * title or a date for a name (issue #4630). With `--partial`, the files whose
 * name contains the fragment and the assets that declare a uid containing it
 * are listed together.
 */
export function resolveCommand(): Command {
  return new Command("resolve")
    .description("Resolve UUID to file path")
    .argument(
      "<uuid>",
      "Full or partial UUID to resolve: a file named after it, else the asset whose frontmatter declares it (exo__Asset_uid)",
    )
    .option("--vault <path>", "Path to Obsidian vault", process.cwd())
    .option("--format <type>", "Output format: uri|path|json (default: uri)", "uri")
    .option("--output <type>", "Response format: text|json (for MCP tools)", "text")
    .option("--partial", "Match partial UUIDs (returns all matches)")
    .action(async (uuid: string, options: ResolveOptions) => {
      const outputFormat = (options.output || "text") as OutputFormat;
      ErrorHandler.setFormat(outputFormat);

      try {
        const startTime = Date.now();

        // Validate UUID format (basic validation)
        if (!isValidUuidFormat(uuid)) {
          throw new InvalidArgumentsError(
            `Invalid UUID format: ${uuid}`,
            "exocortex resolve <uuid> [--format uri|path|json] [--partial]",
            { uuid },
          );
        }

        const vaultPath = resolve(options.vault);
        if (!existsSync(vaultPath)) {
          throw new VaultNotFoundError(vaultPath);
        }

        // Find matching files
        const matches = await findFilesWithUuid(
          vaultPath,
          uuid,
          options.partial ?? false,
        );
        const duration = Date.now() - startTime;

        if (matches.length === 0) {
          if (outputFormat === "json") {
            const response = ResponseBuilder.error(
              ErrorCode.VALIDATION_FILE_NOT_FOUND,
              `UUID not found: ${uuid}`,
              ExitCodes.FILE_NOT_FOUND,
              { context: { uuid } },
            );
            console.log(JSON.stringify(response, null, 2));
          } else {
            console.error(`UUID not found: ${uuid}`);
          }
          process.exit(1);
        }

        // Output results based on format
        if (options.partial || matches.length > 1) {
          // Multiple matches
          outputMultipleResults(
            matches,
            vaultPath,
            options.format,
            outputFormat,
            uuid,
            duration,
          );
        } else {
          // Single match
          outputSingleResult(
            matches[0],
            vaultPath,
            options.format,
            outputFormat,
            uuid,
            duration,
          );
        }
      } catch (error) {
        ErrorHandler.handle(error as Error);
      }
    });
}

/**
 * Validates UUID format (full or partial)
 * Accepts:
 * - Full UUID: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
 * - Partial UUID: at least 4 hex characters
 */
function isValidUuidFormat(uuid: string): boolean {
  // Must be at least 4 characters for partial match
  if (uuid.length < 4) {
    return false;
  }

  // Allow full UUID format or hex-only partial
  const fullUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const partialPattern = /^[0-9a-f-]+$/i;

  return fullUuidPattern.test(uuid) || partialPattern.test(uuid);
}

/** A file name that starts with a canonical uuid — the name an asset normally has. */
const NAMED_AFTER_A_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * Finds the markdown files the UUID resolves to.
 *
 * A file NAMED after the uid wins: that is how a `[[<uid>]]` link resolves, and
 * it costs one directory walk with no file read. Only when no name carries the
 * uid does the lookup fall back to the files that DECLARE it
 * (`findFilesDeclaringUuid`, issue #4630) — in two steps, cheapest first:
 *
 *   1. files not named after a uuid at all: a date, a title. That is where the
 *      assets this fallback exists for are, and there are few of them (675 of
 *      87,847 files across three live vaults, 2026-12-02);
 *   2. files named after ANOTHER uuid than the one they declare — a data defect
 *      (1 live file), but one the graph still serves under the declared uid.
 *      Reached only when nothing else was found, because it reads the head of
 *      every remaining file.
 *
 * `--partial` asks "which assets carry this fragment", not "which file is
 * this uid", so there a name match does not end the search: the declarations
 * of step 1 are listed next to it (review of PR #4654). Step 2 keeps its
 * place — last, and only when names and step 1 gave nothing.
 */
async function findFilesWithUuid(
  vaultPath: string,
  uuid: string,
  partial: boolean,
): Promise<UuidMatch[]> {
  const named: UuidMatch[] = [];
  const namedOtherwise: string[] = [];
  const namedAfterAnotherUuid: string[] = [];
  const uuidLower = uuid.toLowerCase();

  function walk(dir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        // Skip hidden directories and common non-content directories
        if (!entry.name.startsWith(".") && entry.name !== "node_modules") {
          walk(fullPath);
        }
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const fileNameLower = entry.name.toLowerCase();
        // Partial match: filename contains the UUID fragment.
        // Exact match: filename starts with the UUID or is exactly the UUID —
        // handles both "uuid.md" and "uuid - title.md" patterns.
        const nameCarriesUuid = partial
          ? fileNameLower.includes(uuidLower)
          : fileNameLower.startsWith(uuidLower + ".md") ||
            fileNameLower.startsWith(uuidLower + " ") ||
            fileNameLower.startsWith(uuidLower + "-");

        if (nameCarriesUuid) {
          named.push({
            absolutePath: fullPath,
            uuid: extractUuidFromFilename(entry.name),
          });
        } else if (NAMED_AFTER_A_UUID.test(entry.name)) {
          namedAfterAnotherUuid.push(fullPath);
        } else {
          namedOtherwise.push(fullPath);
        }
      }
    }
  }

  walk(vaultPath);
  if (!partial && named.length > 0) return named;

  const declaredUnderAnotherName = await findFilesDeclaringUuid(
    namedOtherwise,
    uuidLower,
    partial,
  );
  // `named` is empty here unless `--partial`; a file is in one list only.
  const found = [...named, ...declaredUnderAnotherName];
  if (found.length > 0) return found;
  return findFilesDeclaringUuid(namedAfterAnotherUuid, uuidLower, partial);
}

/**
 * How much of a file is read to find its frontmatter without reading its body.
 * Exported for the test that builds a block longer than it.
 */
export const RESOLVE_FRONTMATTER_HEAD_BYTES = 16 * 1024;

/**
 * How many files are read at once. The cost of the fallback is the number of
 * files opened, not the bytes read: on a 74,000-file vault one file at a time
 * took 15.6 s, sixteen at a time 3.1 s, and sixty-four no less (2026-12-02).
 */
const RESOLVE_READ_CONCURRENCY = 16;

/**
 * Issue #4630 — the files, among `markdownFiles`, whose FRONTMATTER declares
 * the uid (`exo__Asset_uid`).
 *
 * `resolve` used to look at file NAMES only, so an asset whose name is not its
 * uid answered "UUID not found" although the file was on disk and `query`
 * returned its triples (the graph identifies an asset by the uid it declares).
 * That is not an exotic shape: daily and weekly notes are named by date by
 * design, older notes keep a title for a name, and a file can carry another
 * uid in its name than the one it declares.
 *
 * The verdict belongs to the product's own reader — `matchFrontmatterBlock` +
 * `parseYamlFrontmatterTolerant`, the pair the vault adapter reads frontmatter
 * with — so `resolve` reads a declaration the way the graph does.
 * The text test in front of it is only a pre-filter (a frontmatter block that
 * does not mention the uid cannot declare it): a uid held by another property
 * is not a declaration, and the body is not looked at.
 *
 * Without `--partial` the declared uid has to BE the argument or start with it
 * up to a dash — the two shapes the file-name test accepts, so a leading
 * segment (`resolve 3b584ede`) finds a declared uid as it finds a file name.
 *
 * Matches come back in the order of `markdownFiles`, whatever order the reads
 * finish in.
 */
async function findFilesDeclaringUuid(
  markdownFiles: readonly string[],
  uuidLower: string,
  partial: boolean,
): Promise<UuidMatch[]> {
  // `uuidLower` is hex digits and dashes only (`isValidUuidFormat`), so it is
  // safe as a pattern.
  const mentionsUuid = new RegExp(uuidLower, "i");
  const declaredAt: (string | undefined)[] = new Array<string | undefined>(
    markdownFiles.length,
  );
  let next = 0;

  const reader = async (): Promise<void> => {
    const head = Buffer.alloc(RESOLVE_FRONTMATTER_HEAD_BYTES);
    while (next < markdownFiles.length) {
      const index = next++;
      let frontmatter: string | null;
      try {
        frontmatter = await readFrontmatterBody(markdownFiles[index], head);
      } catch {
        continue; // unreadable, or gone since the walk — not a match
      }
      if (frontmatter === null || !mentionsUuid.test(frontmatter)) continue;

      const declared = declaredUid(frontmatter, markdownFiles[index]);
      if (declared === null) continue;
      const declaredLower = declared.toLowerCase();
      if (
        partial
          ? declaredLower.includes(uuidLower)
          : declaredLower === uuidLower ||
            declaredLower.startsWith(uuidLower + "-")
      ) {
        declaredAt[index] = declared;
      }
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(RESOLVE_READ_CONCURRENCY, markdownFiles.length) },
      reader,
    ),
  );

  const matches: UuidMatch[] = [];
  declaredAt.forEach((uuid, index) => {
    if (uuid !== undefined) {
      matches.push({ absolutePath: markdownFiles[index], uuid });
    }
  });
  return matches;
}

/**
 * The body of a file's frontmatter block, or `null` when the file has none —
 * reading only the head of the file whenever the block ends inside it.
 *
 * The whole file is read in one case only: the head opens a block that does
 * not end inside the head (a block longer than the head, or a closing fence
 * the cut falls into). A block that ends inside the head is the block the
 * full text has — a closing fence is a line that starts with three dashes,
 * and the first such line of the head is the first of the file.
 *
 * Head and whole file are read through ONE open handle: reading the path a
 * second time could meet another file than the one whose head was judged.
 *
 * @param head scratch buffer of one reader, reused across its files
 */
async function readFrontmatterBody(
  absolutePath: string,
  head: Buffer,
): Promise<string | null> {
  const file = await open(absolutePath, "r");
  try {
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    const headText = head.toString("utf-8", 0, bytesRead);
    const wholeFileIsInHead = bytesRead < head.length;

    const inHead = matchFrontmatterBlock(headText);
    if (inHead !== null) return inHead.body;
    // No block in the head: the whole file was the head, or it does not even
    // open with a fence — either way there is none to look for. A RUN of byte
    // order marks may precede the fence: the reader skips all of them (#4452).
    if (wholeFileIsInHead || !/^\uFEFF*---/.test(headText)) return null;
    // The head was read BY POSITION, which leaves the handle at the start of
    // the file — so this reads the whole of it (axis R17).
    return matchFrontmatterBlock(await file.readFile("utf-8"))?.body ?? null;
  } finally {
    await file.close();
  }
}

/**
 * The `exo__Asset_uid` a frontmatter body declares, or `null` when it declares
 * none. `filePath` only names the file in the reader's own warnings.
 */
function declaredUid(frontmatter: string, filePath: string): string | null {
  const value = parseYamlFrontmatterTolerant(
    frontmatter,
    filePath,
  )?.exo__Asset_uid;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Converts a file path to obsidian:// URI
 */
function pathToObsidianUri(relativePath: string): string {
  const encoded = encodeURI(relativePath);
  return `obsidian://vault/${encoded}`;
}

/**
 * Extracts UUID from filename (assumes UUID is at the start)
 */
function extractUuidFromFilename(filename: string): string {
  // Match UUID pattern at start of filename
  const match = filename.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (match) {
    return match[1];
  }
  // Return filename without extension as fallback
  return basename(filename, ".md");
}

/**
 * Outputs a single match result
 */
function outputSingleResult(
  match: UuidMatch,
  vaultPath: string,
  format: "uri" | "path" | "json",
  outputFormat: OutputFormat,
  searchUuid: string,
  duration: number,
): void {
  const { absolutePath, uuid } = match;
  const relativePath = relative(vaultPath, absolutePath);
  const uri = pathToObsidianUri(relativePath);

  if (outputFormat === "json") {
    const result: ResolveResult = {
      uuid,
      path: relativePath,
      absolutePath,
      uri,
    };
    const response = ResponseBuilder.success(result, {
      durationMs: duration,
      searchUuid,
    });
    console.log(JSON.stringify(response, null, 2));
  } else {
    switch (format) {
      case "path":
        console.log(absolutePath);
        break;
      case "json":
        console.log(
          JSON.stringify(
            {
              uuid,
              path: relativePath,
              absolutePath,
              uri,
            },
            null,
            2,
          ),
        );
        break;
      case "uri":
      default:
        console.log(uri);
        break;
    }
  }
}

/**
 * Outputs multiple match results (for --partial flag)
 */
function outputMultipleResults(
  matches: UuidMatch[],
  vaultPath: string,
  format: "uri" | "path" | "json",
  outputFormat: OutputFormat,
  searchUuid: string,
  duration: number,
): void {
  const results = matches.map(({ absolutePath, uuid }) => {
    const relativePath = relative(vaultPath, absolutePath);
    const uri = pathToObsidianUri(relativePath);

    return {
      uuid,
      path: relativePath,
      absolutePath,
      uri,
    };
  });

  if (outputFormat === "json") {
    const response = ResponseBuilder.success(
      { matches: results, count: results.length },
      {
        durationMs: duration,
        searchUuid,
        itemCount: results.length,
      },
    );
    console.log(JSON.stringify(response, null, 2));
  } else {
    switch (format) {
      case "path":
        for (const result of results) {
          console.log(result.absolutePath);
        }
        break;
      case "json":
        console.log(JSON.stringify(results, null, 2));
        break;
      case "uri":
      default:
        for (const result of results) {
          console.log(result.uri);
        }
        break;
    }
  }
}
