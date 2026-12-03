import fs from "fs-extra";
import path from "path";
import * as yaml from "js-yaml";
import {
  IVaultAdapter,
  IFile,
  IFolder,
  IFrontmatter,
  FrontmatterService,
  parseYamlFrontmatterTolerant,
  matchFrontmatterBlock,
  leadingBomLength,
} from "@kitelev/exocortex-core";
import { rewriteInboundWikilinks } from "../utils/wikilinkRewriter.js";

/** UUID v4 pattern for wikilink resolution */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * State of one `walkDirectory` traversal, shared by its recursion (ticket
 * 0a7ddb0d). `rootReal` is resolved lazily — by the first link that reaches
 * the resolved-target test — so a vault without links pays no extra syscall;
 * `visited` holds the real paths of the directories walked through a followed
 * link.
 */
interface SymlinkWalkState {
  rootReal: string | null;
  visited: Set<string>;
}

/** `child` is `parent` itself or lies under it (both absolute, real). */
function isWithinPath(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/**
 * req d30bb1c0 — the refusal of `create` when the target already exists, from
 * EITHER of its two checks (the pre-check, and the exclusive write that closes
 * the gap after it). Same message as ever, byte for byte (callers classify it
 * by text), plus `code: "EEXIST"` on both, so a caller can tell "someone else
 * wrote this path" from every other failure without parsing the message.
 */
function fileAlreadyExists(filePath: string): Error {
  const refusal = new Error(`File already exists: ${filePath}`);
  (refusal as NodeJS.ErrnoException).code = "EEXIST";
  return refusal;
}

export class FileSystemVaultAdapter implements IVaultAdapter {
  /** UUID (lowercase) → relative filepath mapping for O(1) lookups */
  private uuidIndex: Map<string, string> | null = null;

  /**
   * Lower-cased basename → relative filepath. Mirrors Obsidian's
   * metadataCache basename-aware wikilink resolution across the vault.
   */
  private basenameIndex: Map<string, string> | null = null;

  /**
   * Lower-cased frontmatter alias → relative filepath. Required for
   * CLI ↔ plugin triple parity (RFC-027 Phase 3): wikilinks like
   * `[[ems__EffortStatusBacklog]]` must resolve to the file that has
   * `aliases: [ems__EffortStatusBacklog]`, just like Obsidian's
   * metadataCache.getFirstLinkpathDest does.
   */
  private aliasIndex: Map<string, string> | null = null;

  /** Open {@link withFrontmatterSnapshot} scopes; the memory lives while > 0. */
  private snapshotDepth = 0;

  /** Absolute path → frontmatter read in the open snapshot (`null` = none). */
  private snapshotMemo: Map<string, IFrontmatter | null> | null = null;

  constructor(private rootPath: string) {}

  async read(file: IFile): Promise<string> {
    const fullPath = this.resolvePath(file.path);
    if (!(await fs.pathExists(fullPath))) {
      throw new Error(`File not found: ${file.path}`);
    }
    return fs.readFile(fullPath, "utf-8");
  }

  async create(filePath: string, content: string): Promise<IFile> {
    const fullPath = this.resolvePath(filePath);
    if (await fs.pathExists(fullPath)) {
      throw fileAlreadyExists(filePath);
    }
    await fs.ensureDir(path.dirname(fullPath));
    // req d30bb1c0 — exclusive create (`wx`): the check above and the write
    // are two steps, and a caller-chosen uid (`create --uid`) makes two calls
    // aim at the same path. Without the flag the later write silently replaced
    // the earlier one.
    try {
      await fs.writeFile(fullPath, content, { encoding: "utf-8", flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
        throw fileAlreadyExists(filePath);
      }
      throw error;
    }
    this.forgetFrontmatter(fullPath);
    return this.createFileObject(filePath);
  }

  async modify(file: IFile, newContent: string): Promise<void> {
    const fullPath = this.resolvePath(file.path);
    if (!(await fs.pathExists(fullPath))) {
      throw new Error(`File not found: ${file.path}`);
    }
    await fs.writeFile(fullPath, newContent, "utf-8");
    this.forgetFrontmatter(fullPath);
  }

  async delete(file: IFile): Promise<void> {
    const fullPath = this.resolvePath(file.path);
    if (!(await fs.pathExists(fullPath))) {
      throw new Error(`File not found: ${file.path}`);
    }
    await fs.remove(fullPath);
    this.forgetFrontmatter(fullPath);
  }

  async exists(filePath: string): Promise<boolean> {
    const fullPath = this.resolvePath(filePath);
    return fs.pathExists(fullPath);
  }

  getAbstractFileByPath(filePath: string): IFile | IFolder | null {
    const fullPath = this.resolvePath(filePath);

    try {
      const stats = fs.statSync(fullPath);

      if (stats.isFile()) {
        return this.createFileObject(filePath);
      } else if (stats.isDirectory()) {
        return this.createFolderObject(filePath);
      }
    } catch (error) {
      return null;
    }

    return null;
  }

  getAllFiles(): IFile[] {
    const files: IFile[] = [];
    this.walkDirectory(this.rootPath, (filePath) => {
      if (filePath.endsWith(".md")) {
        const relativePath = path.relative(this.rootPath, filePath);
        files.push(this.createFileObject(relativePath));
      }
    });
    return files;
  }

  getFrontmatter(file: IFile): IFrontmatter | null {
    let fullPath: string;
    try {
      fullPath = this.resolvePath(file.path);
    } catch {
      // A malformed IFile (no string path) — the contract before the snapshot
      // answered `null` here, not a TypeError. Nothing is remembered for it.
      return null;
    }
    const memo = this.snapshotMemo;
    if (memo !== null && memo.has(fullPath)) {
      return memo.get(fullPath) ?? null;
    }
    let frontmatter: IFrontmatter | null;
    try {
      const content = fs.readFileSync(fullPath, "utf-8");
      frontmatter = this.extractFrontmatter(content);
    } catch (error) {
      frontmatter = null;
    }
    memo?.set(fullPath, frontmatter);
    return frontmatter;
  }

  /**
   * ems__Bug 67e9be8b — one {@link getFrontmatter} read per file per vault walk.
   * (The lazy alias/basename index of `getFirstLinkpathDest` is a separate pass
   * with its own `readFileSync`, built once per adapter on the first link that
   * is neither a UID nor an existing relative path — it is not routed through
   * this memory.)
   *
   * While `run` is pending, {@link getFrontmatter} answers each path from
   * memory after its first read (a `null` answer included). The core converter
   * runs `convertVaultWithValidation` inside this scope (optional capability on
   * `IVaultFrontmatterManager`), because a walk asks for the frontmatter of the
   * TARGET of every wikilink again: on a vault-exodev copy (66 244 files, CLI
   * v17.20.0) one `create --validate` made 745 368 reads, a single target was
   * read 43 743 times, and the walk took 105 s against 16 s without
   * `--validate`.
   *
   * Why the memory is keyed by path alone, with no mtime/size check:
   *  - It lives exactly as long as one walk. Outside the scope every call reads
   *    the disk as before — callers that read a file right after writing it
   *    (`apply`'s created-asset report) keep their freshness.
   *  - The walk itself writes nothing. Writes made through THIS adapter while a
   *    scope is open still drop the path (and `updateLinks`, which rewrites files
   *    across the vault, drops everything), so they are read back fresh.
   *  - A file changed by ANOTHER process mid-walk was a torn read before as well
   *    (its own triples from one version, the references to it resolved from the
   *    next); with the memory both come from the first read.
   *
   * ⛔ Within the scope the SAME object is handed to every caller asking for one
   * path, so a caller that mutates it changes what the next caller sees. The
   * converter and `discoverFileSpaceExclusions` only read it.
   *
   * ⛔ The memory belongs to the adapter INSTANCE, not to an async context: any
   * other task on the same instance while the scope is open gets remembered
   * answers too. Do not share one instance between a walk and code that writes
   * files around the adapter (plain `fs`) during that walk — every walk in the
   * CLI today uses its own instance; `loadVaultTriples({ vaultAdapter })` is the
   * entry where a shared instance could appear.
   *
   * Cost: the parsed frontmatter of every walked file is held until the scope
   * ends (measured ≈ 9 MB on a corpus of ≈ 7 000 files, about 6.5 % of the triples'
   * own footprint); it is released with the scope.
   *
   * Nested scopes share the outer memory; it is dropped when the outermost one
   * settles, on success or failure alike.
   */
  async withFrontmatterSnapshot<T>(run: () => Promise<T>): Promise<T> {
    if (this.snapshotDepth === 0) {
      this.snapshotMemo = new Map();
    }
    this.snapshotDepth++;
    try {
      return await run();
    } finally {
      this.snapshotDepth--;
      if (this.snapshotDepth === 0) {
        this.snapshotMemo = null;
      }
    }
  }

  /** Drop one path (or, with no argument, everything) from an open snapshot. */
  private forgetFrontmatter(fullPath?: string): void {
    if (this.snapshotMemo === null) return;
    if (fullPath === undefined) {
      this.snapshotMemo.clear();
    } else {
      this.snapshotMemo.delete(fullPath);
    }
  }

  /**
   * The ONE cause of a null `getFrontmatter` that is a defect: a frontmatter
   * block that is PRESENT and does NOT parse. Contract + why the three outcomes
   * are kept apart: `IVaultFrontmatterManager.getFrontmatterParseFailure`.
   *
   * ⛔ The predicate STARTED OUT identical to `updateFrontmatter`'s below and is NOT
   * any more — the earlier wording of this line ("the SAME one … already uses") was
   * made false by the review fix for comment-only bodies, and is withdrawn here rather
   * than left to rot. Both still agree that a block must be present and that an EMPTY
   * one (`---\n\n---`) is a legitimate "no keys yet"; they now differ on a body of
   * ONLY YAML comments, and that difference is DELIBERATE because the two paths answer
   * different questions:
   *
   *   - READ (here): "is there a failure to report?" → No. A comment-only block carries
   *     no keys, exactly like an empty one; reporting it would be noise.
   *   - WRITE (`updateFrontmatter`): "may I re-serialise this block?" → No. Patching
   *     rewrites the whole block through js-yaml, which would DESTROY the comment, so
   *     refusing is the correct answer even though there are no keys to lose.
   *
   * ⇒ Do not "unify" them without deciding that question first: making the write path
   * silent here would silently delete a user's comment on the next patch.
   *
   * The message comes from js-yaml itself rather than being authored here, so
   * it cannot drift from what actually rejected the file.
   *
   * ⛔ COST, stated honestly because an earlier draft of this comment got it
   * wrong: the caller asks whenever `getFrontmatter` returned null, and that is
   * true for EVERY ordinary note with no block at all — not only for the rare
   * malformed one. So this performs a second full read + regex pass over those
   * files on every vault walk.
   *
   * ⛤ MEASURED, not guessed (2026-09-28, the three canonical vaults): files
   * with no block at all number **17 of 54 314** `.md`, so on this corpus the
   * extra read is negligible. The cost scales with that count, which is
   * vault-dependent — a vault of ordinary notes would pay more. What is NOT
   * conditional is the withdrawal of the old claim: "runs only for a file that
   * already failed" was false, and a comment that misstates its own mechanism
   * is the defect whatever the number turns out to be.
   */
  getFrontmatterParseFailure(file: IFile): { reason: string } | null {
    let content: string;
    try {
      // Read-then-catch, no exists/stat probe first (`js/file-system-race`).
      content = fs.readFileSync(this.resolvePath(file.path), "utf-8");
    } catch {
      // Unreadable or gone — that is not a PARSE failure, and claiming one
      // would put a wrong reason in front of the user.
      return null;
    }
    // ⛤ The SAME normalized matcher the read path used (BOM skipped, `\r?\n`
    //    fences) — by construction, not by a parallel regex that could drift.
    const blockBody =
      matchFrontmatterBlock(content)?.body;
    if (blockBody === undefined) return null;
    // ⛤ A body with NO CONTENT LINE — only blanks and `#` comments — means what
    //    the blessed empty block `---\n\n---` means: "no keys yet". js-yaml
    //    throws `expected a document, but the input is empty` on it (measured,
    //    not assumed), so without this it would land in the catch below and be
    //    reported — noise on a legitimate authoring shape (review of PR #4439).
    // ⛔ Judged on the INPUT, not on the parser's wording: matching that message
    //    would pin the diagnostic to a dependency's prose, the same mistake the
    //    axis avoids by asserting `(line:column)` instead of the message text.
    // ⛔ ASCII-ONLY, и это НЕ педантизм. `String.prototype.trim()` снимает целый класс
    //    юникодных пробелов (NBSP U+00A0, EN/EM SPACE, IDEOGRAPHIC SPACE, BOM), а js-yaml
    //    разделителем перед `#` считает ТОЛЬКО ASCII space/tab. Предикат на `.trim()`
    //    молчал бы о теле `<NBSP># c`, которое парсер грузит РЕАЛЬНЫМ скаляром `" # c"`
    //    (а с BOM — бросает ДРУГУЮ ошибку) — то есть ровно тот тихий дроп, ради
    //    устранения которого этот метод и заведён. Измерено на js-yaml 5.3.0, который
    //    резолвит `packages/cli` (⛔ не корневой 4.3.1 — verify-before-assert §A18).
    //    ⛤ Хвостовой `\r` допускается, и с req `c05a3565` (#4441) это стало
    //    несущим: прежняя редакция этой строки объясняла допуск тем, что «чисто-CRLF
    //    файл отсекается раньше — его блочный предикат не видит вовсе».
    //    ⛔ Обоснование СНЯТО — матчер теперь CRLF-толерантен, поэтому сюда доходит
    //    и блок, у которого в CRLF и фенсы, и тело. Допуск от этого не меняется
    //    (голая `\r`-строка — та же пустая строка, а не контент), но держится он
    //    уже на семантике `\r`, а не на недостижимости входа.
    const NO_CONTENT_LINE = /^[ \t]*(#.*)?\r?$/;
    const hasContentLine = blockBody
      .split("\n")
      .some((line) => !NO_CONTENT_LINE.test(line));
    if (!hasContentLine) return null;
    if (this.extractFrontmatter(content) !== null) return null;
    try {
      yaml.load(blockBody, { schema: yaml.YAML11_SCHEMA });
      // ⛔ No nullish guard here on purpose: a body of the literal `null` DOES
      //    load to null and is NOT a usable mapping — silencing it would hide a
      //    real malformed asset. The empty-document case is already handled
      //    above, by the input, before we ever parse.
      // Parsed into SOMETHING that is not a usable frontmatter mapping: a bare
      // scalar, a sequence, or a mapping whose keys are not strings (`: : :`
      // loads as `{null: …}`) — the last is what `parseYamlFrontmatterTolerant`
      // rejects, so name the requirement, not just the shape.
      return { reason: "frontmatter is not a mapping with string keys" };
    } catch (error) {
      return {
        reason:
          error instanceof Error ? error.message.split("\n")[0] : String(error),
      };
    }
  }

  /**
   * PATCH the file's frontmatter block with the keys `updater` returns,
   * through the core carrier of the key dialect `FrontmatterService.applyPatch`
   * (req `2a020489`) — in parity with the plugin's `ObsidianVaultAdapter`:
   * `canonicalYamlKey(normalizeIRI(key))` per key, `normalizeIRIValue` per
   * string value, canonical-wins on a dual payload, `LEGACY_YAML_KEYS` of each
   * written canonical key removed, keys the updater does not return preserved
   * (before req `2a020489` this adapter replaced the whole block verbatim and
   * applied none of the dialect). The block is then re-serialised by
   * {@link replaceFrontmatter} exactly as before. Contract on
   * `IVaultFrontmatterManager.updateFrontmatter`.
   *
   * Three outcomes of reading the current block, kept apart on purpose:
   * no block → one is created from the patch; a block that parses → patched;
   * a block that is present but does NOT parse (or is not a mapping) →
   * `Error`, file untouched. Collapsing the last two into `{}` (PR #4243
   * review MEDIUM) would let {@link replaceFrontmatter} overwrite the unreadable
   * block with the patch's keys alone — silent data loss on malformed input,
   * the opposite of the "unreturned keys are preserved" promise.
   */
  async updateFrontmatter(
    file: IFile,
    updater: (current: IFrontmatter) => IFrontmatter,
  ): Promise<void> {
    const content = await this.read(file);
    const parsed = this.extractFrontmatter(content);
    // An EMPTY block (`---\n\n---`) parses to nothing and is a legitimate
    // "no keys yet"; only a block with a non-blank body that still yields no
    // mapping is unreadable.
    const blockBody =
      matchFrontmatterBlock(content)?.body;
    if (parsed === null && blockBody !== undefined && blockBody.trim() !== "") {
      throw new Error(
        `updateFrontmatter: frontmatter of ${file.path} is not parseable — refusing to patch (re-serialising would overwrite the unreadable block)`,
      );
    }
    const target: IFrontmatter = parsed ?? {};
    // The updater sees a COPY: mutating `current` must not bypass the dialect.
    const patch = updater({ ...target });
    FrontmatterService.applyPatch(target, patch);
    const newContent = this.replaceFrontmatter(content, target);
    await this.modify(file, newContent);
  }

  async rename(file: IFile, newPath: string): Promise<void> {
    const oldFullPath = this.resolvePath(file.path);
    const newFullPath = this.resolvePath(newPath);

    if (!(await fs.pathExists(oldFullPath))) {
      throw new Error(`File not found: ${file.path}`);
    }

    await fs.ensureDir(path.dirname(newFullPath));
    await fs.move(oldFullPath, newFullPath);
    this.forgetFrontmatter(oldFullPath);
    this.forgetFrontmatter(newFullPath);
  }

  async createFolder(folderPath: string): Promise<void> {
    const fullPath = this.resolvePath(folderPath);
    await fs.ensureDir(fullPath);
  }

  /**
   * @param options.allowAliasFallback Resolve a linkpath that matches only a frontmatter
   *   `aliases` entry. Defaults to TRUE — every pre-existing caller keeps today's behaviour.
   *   ⛔ Obsidian's `metadataCache.getFirstLinkpathDest` does NOT resolve aliases (verified in
   *   DevTools: `getFirstLinkpathDest('ems__Task','')` → null), so any CLI surface that must
   *   MATCH the plugin — the displayName oracle in particular — passes `false`. Leaving it on
   *   there would let the CLI resolve a link the plugin cannot, and compose a different name.
   */
  getFirstLinkpathDest(
    linkpath: string,
    sourcePath: string,
    options?: { allowAliasFallback?: boolean },
  ): IFile | null {
    // Step 1: Strip wikilink alias if present: "uuid|label" → "uuid"
    const cleanLinkpath = linkpath.split("|")[0].trim();

    // Handle empty linkpath after stripping
    if (!cleanLinkpath) {
      return null;
    }

    // Step 2: Check if linkpath is a UUID and resolve via index
    if (UUID_PATTERN.test(cleanLinkpath)) {
      // Build index lazily on first UUID lookup
      if (this.uuidIndex === null) {
        this.buildUuidIndex();
      }

      const normalizedUuid = cleanLinkpath.toLowerCase();
      const relativePath = this.uuidIndex!.get(normalizedUuid);

      if (relativePath) {
        return this.createFileObject(relativePath);
      }

      // UUID not found in index - return null
      return null;
    }

    // Step 3: Fall back to existing relative path resolution for non-UUID linkpaths
    const sourceDir = path.dirname(this.resolvePath(sourcePath));
    let resolvedPath: string;

    if (path.isAbsolute(cleanLinkpath)) {
      resolvedPath = this.resolvePath(cleanLinkpath);
    } else {
      resolvedPath = path.resolve(sourceDir, cleanLinkpath);
    }

    if (!cleanLinkpath.endsWith(".md")) {
      resolvedPath += ".md";
    }

    if (fs.existsSync(resolvedPath)) {
      const relativePath = path.relative(this.rootPath, resolvedPath);
      return this.createFileObject(relativePath);
    }

    // Step 4: basename lookup (matches Obsidian) and, unless opted out, a frontmatter-alias
    // lookup (does NOT — Obsidian resolves basenames only). See getFirstLinkpathDest's docstring.
    if (this.basenameIndex === null || this.aliasIndex === null) {
      this.buildLinkpathIndex();
    }

    const linkKey = cleanLinkpath.toLowerCase();
    const basenameMatch = this.basenameIndex!.get(linkKey);
    if (basenameMatch) {
      return this.createFileObject(basenameMatch);
    }

    // Basename above mirrors Obsidian; the alias hop below does NOT (see the options docstring).
    if (options?.allowAliasFallback !== false) {
      const aliasMatch = this.aliasIndex!.get(linkKey);
      if (aliasMatch) {
        return this.createFileObject(aliasMatch);
      }
    }

    return null;
  }

  /**
   * Build basename- and alias-to-filepath indexes by scanning the vault
   * once. Mirrors Obsidian's metadataCache.getFirstLinkpathDest semantics
   * required for CLI ↔ plugin triple parity (RFC-027 Phase 3).
   *
   * Conflict policy: first-write-wins. Obsidian itself produces a single
   * winner for ambiguous basenames/aliases; we choose deterministically
   * by traversal order rather than overwriting, so repeated lookups are
   * stable within one process.
   */
  private buildLinkpathIndex(): void {
    this.basenameIndex = new Map();
    this.aliasIndex = new Map();

    this.walkDirectory(this.rootPath, (fullPath) => {
      if (!fullPath.endsWith(".md")) {
        return;
      }

      const relativePath = path.relative(this.rootPath, fullPath);
      const basename = path.basename(fullPath, ".md").toLowerCase();
      if (!this.basenameIndex!.has(basename)) {
        this.basenameIndex!.set(basename, relativePath);
      }

      let raw: string;
      try {
        raw = fs.readFileSync(fullPath, "utf-8");
      } catch {
        return; // Permission/IO errors – skip this file.
      }

      const frontmatter = this.extractFrontmatter(raw);
      if (!frontmatter) {
        return;
      }

      const aliases = frontmatter.aliases;
      const aliasList = Array.isArray(aliases)
        ? aliases
        : typeof aliases === "string"
          ? [aliases]
          : [];

      for (const alias of aliasList) {
        if (typeof alias !== "string") continue;
        const key = alias.trim().toLowerCase();
        if (!key) continue;
        if (!this.aliasIndex!.has(key)) {
          this.aliasIndex!.set(key, relativePath);
        }
      }
    });
  }

  /**
   * Build UUID-to-filepath index by scanning the vault.
   * Called lazily on first UUID lookup.
   */
  private buildUuidIndex(): void {
    this.uuidIndex = new Map();

    this.walkDirectory(this.rootPath, (fullPath) => {
      if (fullPath.endsWith(".md")) {
        const filename = path.basename(fullPath, ".md");
        // Check if filename starts with a UUID
        const uuidMatch = filename.match(
          /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
        );
        if (uuidMatch) {
          const uuid = uuidMatch[1].toLowerCase();
          const relativePath = path.relative(this.rootPath, fullPath);
          this.uuidIndex!.set(uuid, relativePath);
        }
      }
    });
  }

  async process(file: IFile, fn: (content: string) => string): Promise<string> {
    const content = await this.read(file);
    const newContent = fn(content);
    await this.modify(file, newContent);
    return newContent;
  }

  getDefaultNewFileParent(): IFolder | null {
    return {
      path: "",
      name: "",
    };
  }

  /**
   * Rewrites wikilinks pointing at `oldBasename` so they collapse to a bare
   * `[[newBasename]]` — display label is resolved at render time from the
   * target's `exo__Asset_label`. Honors fenced/inline code-block exclusion.
   * Issue #3113.
   *
   * The file being renamed is NOT skipped (ems__Bug 5b4de3bf): its own links
   * to `oldBasename` — an ontology's `exo__Asset_isDefinedBy: "[[<self>]]"`,
   * a body `[[<self>#Heading]]` — dangle once the file is renamed, exactly
   * like inbound ones. `RenameToUidService` calls this BEFORE `rename`, so
   * the file is still at `oldPath` and is rewritten in place; the old
   * basename it keeps in `aliases:` / `exo__Asset_label` is a plain scalar,
   * not a wikilink, and is left alone.
   */
  async updateLinks(
    _oldPath: string,
    newPath: string,
    oldBasename: string,
  ): Promise<void> {
    const newBasename = path.basename(newPath, ".md");
    await rewriteInboundWikilinks(this.rootPath, oldBasename, newBasename);
    // Rewrites files across the vault, outside `modify` — forget them all.
    this.forgetFrontmatter();
  }

  private resolvePath(filePath: string): string {
    if (path.isAbsolute(filePath)) {
      return filePath;
    }
    // #3761 — a co-location folder resolver that "relativized" an ABSOLUTE
    // vault path by stripping its leading slash (`replace(/^\/+/, "")`) yields
    // a fake-relative `<vault-root-without-leading-slash>/assetspaces/...`
    // string. It is not `path.isAbsolute`, so the guard above misses it and
    // `path.join(rootPath, …)` nests the entire vault-root path UNDER the vault
    // root, `mkdir -p`-ing a phantom duplicate tree. Detect that the
    // "relative" arg is the vault's own absolute path with a stripped leading
    // slash and resolve it to the correct in-vault location instead. Normalize
    // any trailing separator on the root so the guard holds regardless of how
    // the caller constructed `rootPath`.
    const root = this.rootPath.replace(/[/\\]+$/, "");
    const reAbsolute = path.sep + filePath;
    if (reAbsolute === root || reAbsolute.startsWith(root + path.sep)) {
      return reAbsolute;
    }
    return path.join(this.rootPath, filePath);
  }

  private createFileObject(filePath: string): IFile {
    // Match Obsidian TFile semantics: `basename` is the name WITHOUT extension
    // and `name` is the full filename. Shared services in `packages/core`
    // (GenericAssetCreationService.inheritParentContext, NoteToRDFConverter,
    // AreaHierarchyBuilder) rely on this contract.
    const name = path.basename(filePath);
    const basename = path.basename(filePath, path.extname(filePath));
    const parentPath = path.dirname(filePath);

    return {
      path: filePath,
      basename,
      name,
      parent: parentPath !== "." ? this.createFolderObject(parentPath) : null,
    };
  }

  private createFolderObject(folderPath: string): IFolder {
    return {
      path: folderPath,
      name: path.basename(folderPath),
    };
  }

  /**
   * ⛤ The block predicate lives in core — `matchFrontmatterBlock`
   * (`packages/core/src/utilities/frontmatterBlock.ts`, req `1dfbd427`, #4453).
   *
   * Until #4461 this class carried its own copy: same shape, same tolerance
   * (`\r?\n` on both fences, one leading U+FEFF skipped for MATCHING only,
   * original-string offsets so a write splices around the BOM instead of
   * eating it). Two copies that agree are a latent drift, not a resolved one —
   * the plugin's three copies agreed too, right up until two of them did not
   * (#4453), and this class's own read/diagnostic pair had already drifted once
   * on a nearby predicate (#4439 review). ⛔ So the cure is structural: NO site
   * here may ask "is a block present?" for itself.
   *
   * The read path ({@link extractFrontmatter}), the diagnostic path
   * ({@link getFrontmatterParseFailure}) and the write path
   * ({@link replaceFrontmatter}) all go through that one import. The core
   * helper returns `blockStart`/`blockEnd` into the ORIGINAL string precisely
   * so the write path can keep splicing by index (its docstring says so) — the
   * migration changed no behaviour, which is what req `c05a3565`'s 17 axes
   * B1-B17 assert, unchanged.
   */

  private extractFrontmatter(content: string): IFrontmatter | null {
    const block = matchFrontmatterBlock(content);

    if (!block) {
      return null;
    }

    // #3800: tolerant parse — a duplicated mapping key would otherwise throw
    // and collapse the asset to `null` (0 triples → invisible & unrepairable).
    return parseYamlFrontmatterTolerant(block.body) as IFrontmatter | null;
  }

  /**
   * Re-serialise the frontmatter block (req `27fbe40b`, ticket 73b16cc4):
   *
   * - `quoteStyle: "double"` — the js-yaml **5** option (this package resolves
   *   js-yaml 5.3.0; `quotingType` is the js-yaml 4 spelling and is IGNORED
   *   here — measured on both versions before touching this line): every
   *   scalar js-yaml has to quote (`[[x]]`, a value with `: `, a
   *   timestamp-looking string) is DOUBLE-quoted, the vault convention
   *   (vault-exodev, 2026-09-16: 232 144 double- vs 244 single-quoted scalars)
   *   and the byte-form `FrontmatterService.updateProperty` writes for a
   *   reference (`key: "[[x]]"`). Load-bearing for that parity — locked by an
   *   axis, not just by this comment. The parity is per REFERENCE LINE only:
   *   this method re-dumps the WHOLE block through js-yaml (pre-existing), so
   *   other scalars can change shape on the way — an unquoted YAML 1.1
   *   timestamp (`2026-05-17T19:40:11`) parses to a Date and is re-emitted in
   *   its `.000Z` form, an empty value becomes `null`, a quoted plain word
   *   loses its quotes. The text path touches one line and leaves the rest.
   * - the new block is spliced in BY INDEX. The previous form was
   *   `content.replace(re, () => block)` — a FUNCTION replacer, because a string
   *   one would re-interpret `$&` / `$1` / `` $` `` / `$'` / `$$` inside any
   *   dumped value as a replacement pattern (class #3748 / #3795).
   *   Index-splicing keeps that immunity (nothing is interpreted at all) and
   *   additionally carries a leading BOM across untouched: the byte lives
   *   BEFORE `blockStart`, so it is simply not part of what gets replaced
   *   (req `c05a3565`, #4441). On a file with NO block the new one is inserted
   *   AFTER the BOM for the same reason — prepending it would leave the byte
   *   stranded in the middle of the file.
   */
  private replaceFrontmatter(
    content: string,
    frontmatter: IFrontmatter,
  ): string {
    const frontmatterYaml = yaml.dump(frontmatter, {
      lineWidth: -1,
      noRefs: true,
      quoteStyle: "double",
    });
    const block = `---\n${frontmatterYaml.trim()}\n---`;

    const existing = matchFrontmatterBlock(content);

    if (existing) {
      // ⛤ EXACTLY ONE U+FEFF is written back, whatever N was on disk (req
      // `74419202`, #4452, decision 2). `N>1` is corruption, not an authoring
      // style — no consumer produces it — so carrying the run across would
      // reproduce it on every save. This is the ONE normalisation this write
      // path performs, and it is a deliberate ASYMMETRY against line endings,
      // which it normalises NEVER (decision 1): a lone-CR file keeps its own
      // style, the block is simply replaced whole, exactly as for LF/CRLF.
      // ⛤ Keyed on `blockStart` — core's report of the run's length — rather
      // than on a fresh probe of `content`, so "the write path honours the
      // offsets the predicate returned" stays the load-bearing property (it is
      // what mutant M4_write_path_drops_the_bom falsifies). `N === 1` and
      // `N === 0` are byte-identical to the pre-#4452 behaviour.
      const leadingBom = existing.blockStart > 0 ? "\uFEFF" : "";
      return leadingBom + block + content.slice(existing.blockEnd);
    }
    // ⛔ NOT a second block predicate — that one is core's, imported above.
    // This is only "where does the content proper begin", needed because there
    // is no block to splice around: a new block goes AFTER a leading BOM so the
    // byte stays first. ⛤ The arithmetic is core's too now — `leadingBomLength`
    // is exported for exactly this call site (req `74419202`; #4461 sanctioned
    // either exporting it or keeping a local copy, and the local copy was the
    // drift the shared helper exists to end). It counts the whole RUN, so a
    // doubled BOM on a block-less file no longer leaves its second byte
    // stranded in the middle of the file.
    const bomRun = leadingBomLength(content);
    return (
      (bomRun > 0 ? "\uFEFF" : "") + `${block}\n` + content.slice(bomRun)
    );
  }

  /**
   * Check if a directory entry should be skipped during traversal.
   * Skips hidden directories (starting with .) to avoid:
   * - System directories like .Trash, .DS_Store folders
   * - Configuration directories like .obsidian, .git
   * - Other hidden directories that may have restricted permissions
   */
  private shouldSkipDirectory(name: string): boolean {
    return name.startsWith(".");
  }

  /**
   * Recursively walk directory structure, calling callback for each file.
   *
   * Security features:
   * - Skips hidden directories to avoid .Trash, .obsidian, etc.
   * - Handles EPERM/EACCES errors gracefully by skipping inaccessible directories
   * - Follows a directory SYMLINK only when it leads OUT of the vault (ticket
   *   0a7ddb0d) — so a vault whose `assetspaces/` is a link reads the files
   *   behind it — and walks every such real directory at most once. A link
   *   into the vault or to an ANCESTOR of it is not followed, and neither is
   *   any link BELOW a followed one (only links the walk reaches through real
   *   directories are judged at all). Files are
   *   reported under their LOGICAL path (through the link), never the real one.
   *   ⛔ So the walk is no longer bounded by the vault folder: an outward link
   *   brings in whatever `.md` lies behind it (a deliberate decision of that
   *   ticket; sync collection does not take the space DECLARATIONS reached
   *   through such a link, see `collectVaultSpecs` — files behind a link that
   *   is the mount folder of a real declaration still sync as before).
   *
   * `links` and `realDir` are internal: callers pass neither.
   */
  private walkDirectory(
    dir: string,
    callback: (filePath: string) => void,
    links: SymlinkWalkState = { rootReal: null, visited: new Set() },
    realDir: string | null = null,
  ): void {
    let entries: fs.Dirent[];

    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // Handle permission errors gracefully - skip inaccessible directories
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code === "EPERM" || nodeError.code === "EACCES") {
        return; // Skip this directory silently
      }
      // ticket 0a7ddb0d — below a followed link the directory belongs to a
      // tree OUTSIDE the vault, which the walk before that ticket never
      // entered. Any failure there (ENAMETOOLONG on the longer LOGICAL path,
      // ENOENT in a race, EIO on a detached volume) skips that directory —
      // as the old walk skipped the whole link — instead of failing every
      // command on the vault.
      if (realDir !== null) {
        return;
      }
      throw error; // Re-throw other errors
    }

    // req 265844b7 (ticket 193147b4) — `readdirSync` order is a property of the
    // FILESYSTEM, not a guarantee: APFS hands back directory entries already
    // sorted by name, ext4 hands back hash order. This walk hydrates the CLI
    // triple store (`loadVaultTriples` → `getAllFiles()` → `convertVault`), and
    // `InMemoryTripleStore.matchP` iterates `pso` — a Map, i.e. INSERTION order —
    // so "which definition wins" for a duplicated property label is decided by
    // the order right here. Its structural twin `PropertyNameValidator.walk`
    // already sorts explicitly (ticket 8185c9dd, review #4282 NIT-2, pinned by
    // mutant M12_sort_reversed under req 21ceea14); without this line the two
    // agreed only where the filesystem happened to sort for us.
    //
    // ⛤ The comparator is the JS default string one (UTF-16 code units), copied
    // from that twin — the guarantee is PARITY WITH THE VALIDATOR, not UTF-8 byte
    // order (the two differ on surrogate pairs). ⛔ NOT unified with
    // `NodeFsAdapter.getMarkdownFiles()`, which sorts FULL relative paths (#4272)
    // and is therefore a different order whenever a directory name is a prefix of
    // a file name (measured: per-directory gives `a/b.md a-c.md a-d/e.md a.md`,
    // full-path gives `a-c.md a-d/e.md a.md a/b.md`). Reconciling those two is a
    // separate decision; this walk adopts the order of the walk it must match.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        // Skip hidden directories (.Trash, .obsidian, .git, etc.)
        if (this.shouldSkipDirectory(entry.name)) {
          continue;
        }
        if (realDir === null) {
          this.walkDirectory(fullPath, callback, links, null);
          continue;
        }
        // Below a followed link the real path is tracked by JOINING, not by a
        // syscall: a plain sub-directory of a real directory is that directory
        // plus its name (links below a followed link are not followed, so the
        // join is exact). Recorded so a second vault-level link into the same
        // external tree (a diamond, or a link to its parent) walks it once.
        const childReal = path.join(realDir, entry.name);
        if (links.visited.has(childReal)) {
          continue;
        }
        links.visited.add(childReal);
        this.walkDirectory(fullPath, callback, links, childReal);
      } else if (entry.isFile()) {
        callback(fullPath);
      } else if (entry.isSymbolicLink()) {
        // ticket 0a7ddb0d — a SYMLINK's Dirent answers `false` to BOTH
        // `isDirectory()` and `isFile()`, so before this branch every link was
        // dropped without a word: a vault whose `assetspaces/` is a link loaded
        // an empty graph and `resolve-buttons` printed 0 commands with rc 0.
        // `isSymbolicLink()` is asked only after both of those said no: the
        // Dirent stubs of the unit suites answer `true` to one of them and never
        // get here, and a FIFO, socket or device stays skipped with no syscall.
        // `statSync` follows the link; a dangling link (ENOENT), a self-link
        // (ELOOP) or one gone mid-walk is skipped like before. File links stay
        // skipped (the sanction covers directory links only).
        //
        // ⛔ A link BELOW an already-followed link is never followed, whatever
        // its target (review round 2 of ticket 0a7ddb0d). Inside a followed
        // tree a link that the ORIGINAL vault judges "inside" — say
        // `aaa-alias -> /abs/…/exoas-x` next to `exoas-x` — points OUTSIDE the
        // copy, so the rules below would follow it; sorting first, it took the
        // real directory over under ITS path, and `zz-up -> <store>` under
        // `assetspaces` took over the files of the copy's OWN `inbox` link.
        // Only the links the vault walk reaches through real directories are
        // followed — no syscall is spent on the rest.
        if (realDir !== null) {
          continue; // nested link: never followed
        }
        if (this.shouldSkipDirectory(entry.name)) {
          continue;
        }
        // The link's target AS WRITTEN, resolved from where the link sits in
        // the vault. Inside the vault (or containing it) ⇒ not followed, even
        // when the filesystem resolves it outside: `0-x -> assetspaces/a`
        // next to an outward `assetspaces` link names a folder the walk
        // reaches under `assetspaces/a`, and following `0-x` (it sorts first)
        // would take those files over under ITS path.
        if (this.linkTextStaysInVault(fullPath)) {
          continue;
        }
        const linkReal = this.realDirectoryBehind(fullPath);
        if (linkReal === null) {
          continue;
        }
        if (links.rootReal === null) {
          links.rootReal = this.realPathOrResolved(this.rootPath);
        }
        // The same test on the RESOLVED target. Inside the vault ⇒ not
        // followed: that content is the vault's own — walked under its real
        // path, or deliberately hidden there — and following the link would
        // let it (if it sorts first) take those files over under ITS path.
        // An ANCESTOR of the vault contains the vault itself — a loop through
        // the root that would also drag in everything around it.
        if (
          isWithinPath(linkReal, links.rootReal) ||
          isWithinPath(links.rootReal, linkReal)
        ) {
          continue;
        }
        if (links.visited.has(linkReal)) {
          continue;
        }
        links.visited.add(linkReal);
        this.walkDirectory(fullPath, callback, links, linkReal);
      }
    }
  }

  /**
   * `true` when the link's target text, resolved from the link's own (logical)
   * folder, is the vault root, lies under it, or contains it. No filesystem
   * access beyond `readlink`; a link that cannot be read answers `false` and
   * is judged by {@link realDirectoryBehind}.
   */
  private linkTextStaysInVault(linkPath: string): boolean {
    let target: string;
    try {
      target = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
    } catch {
      return false;
    }
    const root = path.resolve(this.rootPath);
    return isWithinPath(target, root) || isWithinPath(root, target);
  }

  /**
   * Real path of the directory a link leads to, or `null` when it leads to no
   * directory (dangling, self-referential, a file, gone mid-walk).
   * ⛤ `realpathSync.native`, not the JS one, on BOTH sides of the containment
   * test (here and for the root): the native call canonicalises letter case on
   * case-insensitive APFS — a link whose target is written `/users/…` must
   * compare equal to the root's `/Users/…` — while the JS variant keeps the
   * spelling it was given. ⛔ It does NOT canonicalise macOS firmlinks
   * (`/System/Volumes/Data/…`): a link spelled through one is judged outside —
   * a known limit of ticket 0a7ddb0d, not handled here.
   */
  private realDirectoryBehind(linkPath: string): string | null {
    try {
      if (!fs.statSync(linkPath).isDirectory()) {
        return null;
      }
      return fs.realpathSync.native(linkPath);
    } catch {
      return null;
    }
  }

  private realPathOrResolved(p: string): string {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  }
}
