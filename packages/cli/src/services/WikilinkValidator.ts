import { NodeFsAdapter } from "../adapters/NodeFsAdapter.js";
import { bodyWikilinks, isPosixBracketExpression } from "@kitelev/exocortex-core";

/**
 * Error thrown when a wikilink references a UUID that does not exist in the vault.
 */
export class WikilinkNotFoundError extends Error {
  constructor(uuid: string, label?: string) {
    const displayLabel = label ? `|${label}` : "";
    super(`Wikilink [[${uuid}${displayLabel}]] \u2014 file not found in vault`);
    this.name = "WikilinkNotFoundError";
  }
}

/**
 * Error thrown when an EXPLICIT `--created-by` named a UID that has NO file in
 * the vault — the `exo__Asset_createdBy` sibling of `ClassRefNotFoundError`
 * (ticket 36bd4ee0, issue #4448).
 *
 * Same mechanism as the class half (#4438): `exo__Asset_createdBy` is assembled
 * by the core creation service DOWNSTREAM of `propertyValues`, so the
 * {@link WikilinkValidator.validatePropertyValues} call in `planCreate` never
 * inspected it. `create --created-by beef0000-0000-4000-8000-000000000111`
 * therefore exited 0 and wrote an asset whose creator pointed at nothing.
 *
 * ⛤ Scoped to the EXPLICIT flag. The ExoAssistant default is a product
 * constant, not caller input, and stays unvalidated (fail-open) — a minimal
 * vault without that identity file must still be writable.
 *
 * The message names the unresolved UID and the command that finds the real one,
 * because the caller typically HAS the right first 8 characters. `not found` is
 * load-bearing: `ErrorHandler.classifyMessage` maps it to
 * `ExitCodes.FILE_NOT_FOUND` (3), the code the dangling-property and
 * dangling-class refusals already exit with.
 */
export class CreatedByRefNotFoundError extends Error {
  constructor(createdByUid: string, vaultPath: string) {
    const prefix = createdByUid.slice(0, 8);
    super(
      `Creator [[${createdByUid}]] not found in vault (--created-by ${createdByUid}) — ` +
        `exo__Asset_createdBy would be a dangling reference.\n` +
        `An identity UID is 36 characters; a partially-remembered one lands here.\n` +
        `Find the real UID:  find '${vaultPath}' -name '${prefix}*.md'\n` +
        `Or pass --skip-wikilink-validation to create the reference anyway.`,
    );
    this.name = "CreatedByRefNotFoundError";
  }
}

/**
 * Validates that wikilinks in property values reference existing files in the vault.
 *
 * Wikilink format: `[[uuid|label]]` or `[[uuid]]`
 *
 * For each wikilink found, checks that a file named `uuid.md` exists in the vault.
 *
 * @example
 * ```typescript
 * const validator = new WikilinkValidator(fsAdapter);
 * await validator.validatePropertyValues(
 *   { "ztlk__Note_developedFrom": "[[abc-123|Label1]],[[def-456|Label2]]" },
 * );
 * ```
 */
export class WikilinkValidator {
  /** Pattern to extract wikilinks: [[uuid|label]] or [[uuid]] */
  private static readonly WIKILINK_PATTERN = /\[\[([^\]|]+)(?:\|[^\]]*)?]]/g;

  /**
   * UIDs (lower-cased) of assets that do not exist YET but will be written by
   * the same invocation — the other items of a `create-batch` run (req
   * 1848dff9-bb2e-43a9-95e7-d917d6cef552). A UUID wikilink naming one of them
   * is valid: the batch is all-or-nothing, so the target exists by the time
   * anything is written. Empty for `create`, which validates exactly as before.
   *
   * ⛤ UUID form only. A label-form linkpath resolves through the target's
   * `exo__Asset_label` / aliases on disk, which a pending asset does not have;
   * in-batch links are therefore written as `[[<uid>]]`, the form the
   * caller-supplied `uid` exists for.
   */
  private readonly pendingUids: ReadonlySet<string>;

  constructor(
    private readonly fsAdapter: NodeFsAdapter,
    options: { pendingUids?: ReadonlySet<string> } = {},
  ) {
    this.pendingUids = options.pendingUids ?? new Set();
  }

  /**
   * Validate all wikilinks found in property values.
   *
   * @param properties - Key-value map of properties to validate
   * @throws WikilinkNotFoundError if any wikilink references a non-existent file
   */
  async validatePropertyValues(
    properties: Record<string, string | string[]>,
  ): Promise<void> {
    for (const [, value] of Object.entries(properties)) {
      // A multi-value property (repeated --property, issue #3759) is an array;
      // validate every element's wikilinks.
      const values = Array.isArray(value) ? value : [value];
      for (const v of values) {
        await this.validateValue(v);
      }
    }
  }

  /**
   * Validate all wikilinks in a single value string.
   *
   * @param value - Property value that may contain wikilinks
   * @throws WikilinkNotFoundError if any wikilink references a non-existent file
   */
  async validateValue(value: string): Promise<void> {
    const wikilinks = this.extractWikilinks(value);

    for (const wikilink of wikilinks) {
      await this.validateWikilink(wikilink.uuid, wikilink.label);
    }
  }

  /**
   * Validate the wikilinks of a markdown BODY — `set-body`'s question (ticket
   * 75d0867d).
   *
   * ⛔ {@link validateValue} treats every `[[…]]` as a link. In a body that is
   * wrong: a bash test quoted in inline code (`` `[[ "$a" > "$b" ]]` ``) or a
   * `[[ … ]]` inside a fenced block is code, not a link, yet `set-body`
   * refused the body ("file not found in vault", rc=3) and the only escape —
   * `--skip-wikilink-validation` — dropped validation for EVERY real link of
   * the note.
   *
   * ⛤ What counts as a body link is decided by core's `bodyWikilinks`, the
   * extractor of the `broken-links` check (req 58d05ded §2): code fences,
   * inline code spans, `<!-- -->` and `%% %%` comments are not links — the
   * rule Obsidian applies when it decides what a click opens. One function,
   * so `validate vault` and `set-body` cannot disagree about WHICH `[[…]]` of
   * the same body is a link (how a target resolves still differs: an anchor
   * `#…` is cut off by broken-links, not here — unchanged by this ticket).
   *
   * ⚠ Known limits, inherited from that extractor and shared with
   * `validate vault` (PR #4694 review, MEDIUM-1): an unclosed `<!--` in the
   * MIDDLE of a line, a backtick fence whose info string holds a backtick, and
   * a fence indented 4+ spaces inside a paragraph open a block to the end of
   * the body although CommonMark does not — links after them go unvalidated.
   * Tracked against the core extractor, not patched in a second copy here.
   *
   * ⛔ Deliberately NOT the graph indexer's rule: `NoteToRDFConverter` still
   * indexes a `[[…]]` inside code as an unresolved `exo:Asset_bodyLink`
   * literal (measured on v17.38.0) — a junk edge tracked as a separate bug.
   * Following the indexer here would keep the false refusal.
   *
   * Line endings are normalised first: `bodyWikilinks` splits on `\n`, and a
   * CRLF closing fence (```` ```\r ````) would never close the block, so every
   * link AFTER it would be read as code and go unvalidated.
   *
   * @param body - The markdown body (no frontmatter)
   * @throws WikilinkNotFoundError if any link outside code/comments is dangling
   */
  async validateBody(body: string): Promise<void> {
    for (const link of this.extractBodyWikilinks(body)) {
      await this.validateWikilink(link.uuid, link.label);
    }
  }

  /**
   * The links {@link validateBody} checks: `bodyWikilinks` over the
   * LF-normalised body, split into target and label the way
   * {@link extractWikilinks} splits them (target = before the first `|`,
   * trimmed), with the same POSIX-class skip (#4219).
   */
  extractBodyWikilinks(body: string): Array<{ uuid: string; label?: string }> {
    const results: Array<{ uuid: string; label?: string }> = [];
    for (const inner of bodyWikilinks(body.replace(/\r\n?/g, "\n"))) {
      const bar = inner.indexOf("|");
      const target = (bar === -1 ? inner : inner.slice(0, bar)).trim();
      if (target.length === 0 || isPosixBracketExpression(target)) continue;
      results.push({
        uuid: target,
        label: bar === -1 ? undefined : inner.slice(bar + 1).trim(),
      });
    }
    return results;
  }

  /**
   * Does a single wikilink TARGET exist in the vault? — the same question
   * {@link validateValue} asks, answered without throwing so a caller can raise
   * its own domain-specific error (ticket a3f3939c / issue #4438: `create`
   * needs a CLASS-specific refusal naming the `--class` argument, not the
   * generic "wikilink not found").
   *
   * Reuses {@link validateWikilink} verbatim, so the resolution rules — UID
   * filename first, `exo__Asset_uid` frontmatter scan as the fallback,
   * linkpath (basename/label/aliases) for a non-UUID reference, and the
   * in-batch `pendingUids` — stay in ONE place. A second, hand-rolled
   * "does the file exist" check would be exactly the drift this avoids.
   *
   * @param target - The wikilink target (a UUID, or a label-form linkpath)
   * @returns true when the target resolves in the vault (or is pending in this batch)
   */
  async targetExists(target: string): Promise<boolean> {
    try {
      await this.validateWikilink(target);
      return true;
    } catch (error) {
      if (error instanceof WikilinkNotFoundError) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Extract all wikilinks from a string value.
   *
   * @param value - String that may contain wikilinks
   * @returns Array of { uuid, label } objects
   */
  extractWikilinks(value: string): Array<{ uuid: string; label?: string }> {
    const results: Array<{ uuid: string; label?: string }> = [];
    const fullPattern = /\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g;
    let match: RegExpExecArray | null;

    while ((match = fullPattern.exec(value)) !== null) {
      const target = match[1].trim();
      // Issue #4219 — `[[:space:]]` is a POSIX character class quoted in the
      // text, not a link. Same predicate the indexer uses, so the two sides
      // agree by construction: what is not indexed is not validated either.
      if (isPosixBracketExpression(target)) continue;
      results.push({
        uuid: target,
        label: match[2]?.trim(),
      });
    }

    return results;
  }

  /**
   * Validate that a single wikilink UUID exists in the vault.
   *
   * @param uuid - UUID or file reference to check
   * @param label - Optional label for error messages
   * @throws WikilinkNotFoundError if file not found
   */
  private async validateWikilink(uuid: string, label?: string): Promise<void> {
    // ⛔ This used to `return` for every non-UUID reference — the comment said
    // "skip date wikilinks like [[2025-01-01]]", the code said "skip anything
    // that is not a UUID". So a label-form linkpath was NEVER checked, and a
    // typo in it produced a bare literal instead of a file-IRI: the join dies,
    // SHACL stays green (a literal is not a dangling ref), and the defect
    // surfaces much later as "the query returns nothing" (#4068).
    //
    // ⛤ The asymmetry pointed the wrong way. Label-form is the shape a JOINABLE
    // reference requires — a bare UUID emits a symbolic IRI that carries none of
    // the target's predicates — so the only working form was the unvalidated one.
    //
    // Label-form now goes through the same "does the target exist" question,
    // resolved the way Obsidian resolves a linkpath: basename, then label,
    // then aliases. A genuinely forward reference (a daily note not yet
    // created) stays expressible via --skip-wikilink-validation, which `create`
    // already has; enumerating exceptions like "except dates" would be a
    // whitelist that goes stale on the first new naming scheme.
    if (!this.looksLikeUUID(uuid)) {
      const resolved = await this.fsAdapter.findFileByLinkpath(uuid);
      if (!resolved) {
        throw new WikilinkNotFoundError(uuid, label);
      }
      return;
    }

    // An asset planned by the same batch: it will exist when anything exists.
    if (this.pendingUids.has(uuid.toLowerCase())) {
      return;
    }

    // Primary: filename-based recursive lookup — the SAME authoritative UID->path
    // discovery used by `exocortex resolve` (findFilesWithUuid). This finds nested
    // UID-canon assets at any depth AND is robust to malformed YAML frontmatter,
    // which the frontmatter scan below cannot read. Without this, `create`
    // rejected a nested UID-wikilink that `resolve` happily found (issue #3701).
    const foundByFilename = await this.fsAdapter.findFileByUidFilename(uuid);
    if (foundByFilename) {
      return;
    }

    // Fallback: frontmatter `exo__Asset_uid` scan — covers assets that are NOT
    // UID-named (e.g. pn__DailyNote `YYYY-MM-DD.md`, period__Week `YYYY-Www.md`)
    // but are referenced by their UID. Keeps validation from regressing for the
    // calendar-plugin whitelist files.
    const foundByUid = await this.fsAdapter.findFileByUID(uuid);
    if (!foundByUid) {
      throw new WikilinkNotFoundError(uuid, label);
    }
  }

  /**
   * Check if a string looks like a UUID (not a date or other reference).
   */
  private looksLikeUUID(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  }
}
