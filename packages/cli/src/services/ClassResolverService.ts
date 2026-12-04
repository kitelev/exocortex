import { NodeFsAdapter } from "../adapters/NodeFsAdapter.js";

/**
 * Error thrown when a class short name cannot be resolved in the vault.
 * Includes available class names as suggestions when available.
 */
export class ClassNotFoundError extends Error {
  constructor(className: string, availableClasses?: string[]) {
    let message = `Class '${className}' not found in vault`;
    if (availableClasses && availableClasses.length > 0) {
      message += `\nAvailable classes: ${availableClasses.join(", ")}`;
    }
    super(message);
    this.name = "ClassNotFoundError";
  }
}

/**
 * Error thrown when `--class` resolved to a UID that has NO file in the vault —
 * the UID-form sibling of {@link ClassNotFoundError} (ticket a3f3939c, issue
 * #4438).
 *
 * A short name that does not exist is caught by the index lookup and raises
 * {@link ClassNotFoundError}. A full UUID used to be passed through unchecked,
 * so a partially-remembered UID (`fe1a4590-0000-0000-0000-000000000000` — the
 * first 8 characters recalled, the tail invented) produced an asset whose
 * `exo__Instance_class` pointed at nothing: queries by class never found it,
 * the UI showed it broken, and SHACL-lite did not report it either.
 *
 * The message names the unresolved UID and the command that finds the real one,
 * because the caller typically HAS the right first 8 characters.
 */
export class ClassRefNotFoundError extends Error {
  constructor(classUid: string, classArg: string, vaultPath: string) {
    const prefix = classUid.slice(0, 8);
    const asTyped = classArg === classUid ? "" : ` (--class ${classArg})`;
    super(
      `Class [[${classUid}]] not found in vault${asTyped} — ` +
        `exo__Instance_class would be a dangling reference.\n` +
        `A class UID is 36 characters; a partially-remembered one lands here.\n` +
        `Find the real UID:  find '${vaultPath}' -name '${prefix}*.md'\n` +
        `Or pass --skip-wikilink-validation to create the reference anyway.`,
    );
    this.name = "ClassRefNotFoundError";
  }
}

export interface ClassResolverOptions {
  /**
   * ems__Bug de7a7592 — the vault-relative paths that may hold the definition
   * of class `name`, or `undefined` when nothing can narrow them (no valid
   * triple cache) — then the full scan runs, exactly as before.
   *
   * ⛔ Contract: the set must include EVERY file whose basename or
   * `exo__Asset_label` is `name`, every file labelled `exo__Class` /
   * `ims__Class` (they decide what a class definition is), and every file the
   * source cannot speak about. Over-including costs a read; under-including
   * changes which UID `--class` resolves to.
   */
  narrow?: (name: string) => Promise<ReadonlySet<string> | undefined>;
}

/**
 * Resolves class short names (e.g. "ztlk__PermanentNote") to their actual UUIDs
 * by scanning vault files for class definitions.
 *
 * Class definitions are vault files where:
 * - `exo__Instance_class` contains `ims__Class`
 * - The file name (without .md) or `exo__Asset_uid` provides the UUID
 * - `exo__Asset_label` or file basename provides the short name
 *
 * @example
 * ```typescript
 * const resolver = new ClassResolverService(fsAdapter);
 * const uuid = await resolver.resolve("/path/to/vault", "ztlk__PermanentNote");
 * // Returns the UUID of ztlk__PermanentNote class definition
 * ```
 */
export class ClassResolverService {
  /** In-memory cache: vaultPath -> Map<shortName, uuid> */
  private cache: Map<string, Map<string, string>> = new Map();
  /**
   * ems__Bug de7a7592 — the narrowed answer per name: `create-batch` resolves
   * the same class for every item, and without this each item re-filtered the
   * whole file list (measured on review: 15.8 ms per item on a 75 964-file vault).
   */
  private readonly narrowedByName = new Map<string, Promise<string | undefined>>();

  constructor(
    private readonly fsAdapter: NodeFsAdapter,
    private readonly options: ClassResolverOptions = {},
  ) {}

  /**
   * Resolve a class short name to its UUID.
   *
   * If the input already looks like a UUID (matches UUID v4 pattern),
   * it is returned as-is (pass-through).
   *
   * @param vaultPath - Path to the vault root
   * @param classShortName - Class short name (e.g. "ztlk__PermanentNote")
   * @returns The UUID of the class
   * @throws ClassNotFoundError if the class cannot be found
   */
  async resolve(vaultPath: string, classShortName: string): Promise<string> {
    // UUID pass-through: if input already looks like a UUID, return as-is
    if (this.isUUID(classShortName)) {
      return classShortName;
    }

    // ems__Bug de7a7592 — answer from the candidate files first. A miss is
    // never final: the full index below answers it, so a name the narrowed
    // set cannot see still resolves, and the error names the same classes.
    const narrowed = await this.resolveNarrowed(classShortName);
    if (narrowed !== undefined) {
      return narrowed;
    }

    const index = await this.getOrBuildIndex(vaultPath);
    const uuid = index.get(classShortName);

    if (!uuid) {
      const availableClasses = Array.from(index.keys()).filter(
        (name) => !this.isUUID(name),
      );
      throw new ClassNotFoundError(classShortName, availableClasses);
    }

    return uuid;
  }

  /**
   * Get all known class names in the vault.
   */
  async listClasses(vaultPath: string): Promise<string[]> {
    const index = await this.getOrBuildIndex(vaultPath);
    return Array.from(index.keys());
  }

  /**
   * Get or build the class name -> UUID index for a vault.
   */
  private async getOrBuildIndex(vaultPath: string): Promise<Map<string, string>> {
    if (this.cache.has(vaultPath)) {
      return this.cache.get(vaultPath)!;
    }

    const index = await this.buildIndex(vaultPath);
    this.cache.set(vaultPath, index);
    return index;
  }

  /**
   * Build the class name -> UUID index by scanning vault files.
   *
   * A file is a class definition when its `exo__Instance_class` references the
   * class metaclass. Two reference forms are recognized:
   *  - legacy label-form wikilinks: `[[exo__Class]]` / `[[ims__Class]]`
   *  - UID-canon form: `[[<metaclass-uuid>]]`, where the metaclass UUID is
   *    discovered from the vault (a file whose `exo__Asset_label` is exactly
   *    `exo__Class` / `ims__Class`) — no metaclass UUID is hardcoded.
   *
   * Under UID-canon TBox (CLAUDE.md) every class definition references the
   * metaclass by UUID, so the legacy string match alone never matches and
   * short-name resolution silently fails — `--class ems__Task` throws while
   * `--class <uuid>` still works via pass-through. Discovering the metaclass
   * UID(s) by label closes that gap (dogfood W1, RFC 7c7859d1).
   *
   * For class-definition files:
   * - exo__Asset_uid is used as the UUID (preferred)
   * - If exo__Asset_uid is missing, the file basename is used if it is a valid UUID
   * - The file basename and exo__Asset_label are used as lookup keys
   */
  private async buildIndex(_vaultPath: string): Promise<Map<string, string>> {
    return this.indexFiles(await this.fsAdapter.getMarkdownFiles());
  }

  /**
   * ems__Bug de7a7592 — {@link buildIndex} over the CANDIDATE files of one
   * name, in the full walk's order, or `undefined` when there are no
   * candidates (no valid cache) or they do not define the name.
   *
   * Equal to the full index for this name by construction: the index entry
   * for a name is written only by class definitions whose basename or label IS
   * that name (last one in walk order wins), and the metaclass UIDs that decide
   * "is a class definition" come only from files labelled `exo__Class` /
   * `ims__Class`. The candidate set must hold every such file — that is the
   * contract of {@link ClassResolverOptions.narrow} — and filtering the full
   * walk keeps their relative order.
   *
   * Not stored in {@link cache}: it is complete for one name only. Memoised
   * per name in {@link narrowedByName}.
   */
  private resolveNarrowed(name: string): Promise<string | undefined> {
    let pending = this.narrowedByName.get(name);
    if (!pending) {
      pending = this.computeNarrowed(name);
      this.narrowedByName.set(name, pending);
    }
    return pending;
  }

  private async computeNarrowed(name: string): Promise<string | undefined> {
    const narrow = this.options.narrow;
    if (!narrow) {
      return undefined;
    }
    let candidates: ReadonlySet<string> | undefined;
    try {
      candidates = await narrow(name);
    } catch {
      return undefined;
    }
    if (!candidates) {
      return undefined;
    }
    const files = (await this.fsAdapter.getMarkdownFiles()).filter((file) =>
      candidates.has(file),
    );
    return (await this.indexFiles(files)).get(name);
  }

  private async indexFiles(files: string[]): Promise<Map<string, string>> {
    const index = new Map<string, string>();

    // Pass 1: read each file's metadata once, extract the minimal fields, and
    // discover the class-metaclass UID(s) by label so UID-canon class refs can
    // be matched without hardcoding a metaclass UUID.
    const entries: {
      basename: string;
      uid?: string;
      label?: string;
      classValues: string[];
    }[] = [];
    const metaclassUids = new Set<string>();

    for (const file of files) {
      try {
        const metadata = await this.fsAdapter.getFileMetadata(file);

        const basename = this.getBasename(file);
        let uid = metadata.exo__Asset_uid;
        if (!uid && this.isUUID(basename)) {
          uid = basename;
        }
        const uidStr = uid ? String(uid) : undefined;

        const rawLabel = metadata.exo__Asset_label;
        const label = typeof rawLabel === "string" ? rawLabel : undefined;

        const instanceClass = metadata.exo__Instance_class;
        const classValues = instanceClass
          ? (Array.isArray(instanceClass)
              ? instanceClass
              : [instanceClass]
            ).map((value) => String(value))
          : [];

        entries.push({ basename, uid: uidStr, label, classValues });

        // Discover class-metaclass UID(s): a file whose label is exactly
        // `exo__Class` / `ims__Class` is the metaclass every class instances.
        if (uidStr && (label === "exo__Class" || label === "ims__Class")) {
          metaclassUids.add(uidStr);
        }
      } catch {
        // Skip files that can't be read
        continue;
      }
    }

    // Pass 2: index files that are class definitions.
    for (const entry of entries) {
      if (!entry.uid) {
        continue;
      }
      if (!this.isClassDefinition(entry.classValues, metaclassUids)) {
        continue;
      }

      // Index by basename (for human-named files like ztlk__PermanentNote.md)
      if (entry.basename) {
        index.set(entry.basename, entry.uid);
      }

      // Index by exo__Asset_label (primary lookup key for UUID-named files)
      if (entry.label && entry.label !== entry.basename) {
        index.set(entry.label, entry.uid);
      }
    }

    return index;
  }

  /**
   * Check whether a file's `exo__Instance_class` values mark it as a class
   * definition. Matches both the legacy label-form (`[[exo__Class]]` /
   * `[[ims__Class]]`) and the UID-canon form (`[[<metaclass-uuid>]]`), where the
   * metaclass UID(s) were discovered from the vault by label.
   */
  private isClassDefinition(
    classValues: string[],
    metaclassUids: Set<string>,
  ): boolean {
    return classValues.some((str) => {
      // Legacy label-form wikilinks.
      if (str.includes("ims__Class") || str.includes("exo__Class")) {
        return true;
      }
      // UID-canon form: a file whose `exo__Instance_class` references a
      // discovered metaclass UID is by definition a class definition. The
      // metaclass UID(s) are only discovered from files labelled
      // `exo__Class` / `ims__Class`, so this match cannot pick up a non-class.
      for (const uid of metaclassUids) {
        if (uid && str.includes(uid)) {
          return true;
        }
      }
      return false;
    });
  }

  /**
   * Get basename from a file path (without .md extension).
   */
  private getBasename(filepath: string): string {
    const parts = filepath.split("/");
    const filename = parts[parts.length - 1];
    return filename.replace(/\.md$/, "");
  }

  /**
   * Check if a string looks like a UUID v4.
   */
  private isUUID(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  }
}
