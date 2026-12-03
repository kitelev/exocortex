import { Command } from "commander";
import {
  resolve,
  relative,
  isAbsolute,
  dirname,
  join,
  basename,
  sep as pathSep,
  posix,
} from "path";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  linkSync,
  copyFileSync,
  unlinkSync,
  constants as fsConstants,
} from "fs";
import {
  FrontmatterService,
  parsePullOnlyList,
  PULL_ONLY_LIST_PATH,
} from "@kitelev/exocortex-core";
import { ErrorHandler } from "../utils/ErrorHandler.js";
import { ExitCodes } from "../utils/ExitCodes.js";
import { CLIError } from "../utils/errors/CLIError.js";
import { ErrorCode } from "../responses/index.js";
import {
  InvalidArgumentsError,
  VaultNotFoundError,
} from "../utils/errors/index.js";
import { FileSystemVaultAdapter } from "../adapters/FileSystemVaultAdapter.js";
import { guardStdioAgainstClosedReader } from "../utils/stdioClosedReader.js";

interface DeleteAssetOptions {
  vault: string;
  yes?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

/** The vault-relative folder deleted assets are moved into. */
export const TRASH_DIR = ".trash";

/** How many referencing files a refusal names (the count is always complete). */
const REFUSAL_LIST_LIMIT = 5;

/**
 * A refusal of `delete-asset`: the target exists and is an asset, but removing
 * it would break something (incoming references, an ontology definition, a
 * pull-only repo). Nothing was moved. Exit code 5 (OPERATION_FAILED) — the same
 * code for every refusal of this kind, so a caller (a headless agent) can tell
 * "refused, archive instead" from a usage error (2) or a missing file (3).
 * `format()` prints the message as-is: it already says what to do.
 */
export class DeleteAssetRefusedError extends CLIError {
  readonly exitCode = ExitCodes.OPERATION_FAILED;
  readonly errorCode = ErrorCode.INTERNAL_OPERATION_FAILED;
  readonly guidance =
    "Remove the references first, or archive the asset instead (apply archive)";

  constructor(message: string, context?: Record<string, unknown>) {
    super(message, context, {
      message:
        "Remove the references first, or archive the asset instead (apply archive)",
    });
  }

  override format(): string {
    return `❌ ${this.message}`;
  }
}

/** One file of the vault that refers to the asset being deleted. */
export interface AssetReference {
  /** Vault-relative path of the referencing file. */
  path: string;
  /** How it refers: the full uid in its text, or a link (wikilink or markdown) by name. */
  kind: "uid" | "wikilink";
}

/**
 * The names a wikilink can resolve the asset by, lower-cased (Obsidian
 * resolves link targets case-insensitively): the vault-relative path without
 * `.md`, the file name without `.md`, the label and every alias.
 */
function linkNamesOf(
  vaultRelative: string,
  label: string | null,
  aliases: string[],
): Set<string> {
  const noExt = vaultRelative.split(pathSep).join("/").replace(/\.md$/i, "");
  const names = new Set<string>([
    noExt.toLowerCase(),
    basename(noExt).toLowerCase(),
  ]);
  for (const n of [label, ...aliases]) {
    if (n !== null && n.trim().length > 0) names.add(n.trim().toLowerCase());
  }
  return names;
}

/** `[[target]]`, `[[target|alias]]`, `[[target#heading]]`, `![[embed]]`. */
const WIKILINK_RE = /\[\[([^[\]\n]+?)\]\]/g;

/** The target part of a wikilink body, normalised for comparison. */
function linkTarget(body: string): string {
  // `\|` — the pipe escaped inside a markdown table cell: the backslash is
  // not part of the target.
  let t = body.split("|")[0].replace(/\\$/, "");
  const hash = t.indexOf("#");
  if (hash >= 0) t = t.slice(0, hash);
  const caret = t.indexOf("^");
  if (caret >= 0) t = t.slice(0, caret);
  return t.trim().replace(/\.md$/i, "").toLowerCase();
}

/** `[text](path.md)`, `[text](<path with spaces.md>)`, `![img](path)`. */
const MDLINK_RE = /\]\(\s*(?:<([^>\n]+)>|([^)\s]+))/g;

/**
 * Does a markdown link in `fromRel` point at the asset (`noExt` = its
 * vault-relative path without `.md`, lower-cased)? Relative to the linking
 * file, vault-absolute (`/…`), or a bare file name — the three forms Obsidian
 * resolves. External URLs never match (they carry a scheme).
 */
function mdLinkHitsAsset(raw: string, fromRel: string, noExt: string): boolean {
  let t = raw;
  try {
    t = decodeURI(t);
  } catch {
    // A malformed escape is compared as written.
  }
  const hash = t.indexOf("#");
  if (hash >= 0) t = t.slice(0, hash);
  // A link with a URL scheme (`https:`, `obsidian:`, `q1:plan.md`) is an
  // external link for Obsidian, not a vault path: without this test the
  // bare-file-name rule below would match `[x](q1:plan.md)` to a file named
  // `q1:plan.md` (axis D35).
  if (t.length === 0 || /^[a-z][a-z0-9+.-]*:/i.test(t)) return false;
  t = t.replace(/\.md$/i, "").toLowerCase();
  if (t.startsWith("/")) return t.slice(1) === noExt;
  const relDir = posix.dirname(fromRel.toLowerCase());
  if (posix.normalize(posix.join(relDir, t)) === noExt) return true;
  return !t.includes("/") && posix.basename(noExt) === t;
}

/** Does a wikilink target resolve to one of the asset's names? */
function linkHitsAsset(target: string, names: Set<string>, noExt: string): boolean {
  if (target.length === 0) return false;
  if (names.has(target)) return true;
  // A partial path (`folder/name`) resolves when it is a path suffix.
  return target.includes("/") && noExt.endsWith(`/${target}`);
}

/**
 * Every file of the vault (the set the CLI graph is built from — hidden
 * directories such as `.trash/` are not part of it) that refers to the asset,
 * the asset's own file excluded. A file is listed once, under the first kind
 * found: the full uid anywhere in its text (a wikilink by uid, a bare uid in a
 * property value, a prose mention), a wikilink by path, file name, label or
 * alias, or a markdown link to the file (relative, vault-absolute or by bare
 * file name).
 *
 * ⛔ Only THIS vault is searched — the founder's decision of 2026-12-03 (RFC
 * 118592f5): references from other vaults of the machine and from other
 * devices are a named limitation, not checked here.
 */
export function findIncomingReferences(
  vaultPath: string,
  vaultRelative: string,
  uid: string,
  label: string | null,
  aliases: string[],
): AssetReference[] {
  const self = vaultRelative.split(pathSep).join("/");
  const noExt = self.replace(/\.md$/i, "").toLowerCase();
  const names = linkNamesOf(vaultRelative, label, aliases);
  const uidLower = uid.toLowerCase();
  const refs: AssetReference[] = [];
  const adapter = new FileSystemVaultAdapter(vaultPath);
  for (const file of adapter.getAllFiles()) {
    const rel = file.path.split(pathSep).join("/");
    if (rel === self) continue;
    let text: string;
    try {
      text = readFileSync(join(vaultPath, file.path), "utf-8");
    } catch {
      // A file that vanished or cannot be read mid-walk is not a reference.
      continue;
    }
    if (text.toLowerCase().includes(uidLower)) {
      refs.push({ path: rel, kind: "uid" });
      continue;
    }
    let hit = false;
    if (text.includes("[[")) {
      for (const m of text.matchAll(WIKILINK_RE)) {
        if (linkHitsAsset(linkTarget(m[1]), names, noExt)) {
          hit = true;
          break;
        }
      }
    }
    if (!hit && text.includes("](")) {
      for (const m of text.matchAll(MDLINK_RE)) {
        if (mdLinkHitsAsset(m[1] ?? m[2], rel, noExt)) {
          hit = true;
          break;
        }
      }
    }
    if (hit) refs.push({ path: rel, kind: "wikilink" });
  }
  return refs;
}

/** Strip one pair of surrounding YAML quotes from a raw frontmatter value. */
function unquote(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2) {
    const q = v[0];
    if ((q === '"' || q === "'") && v[v.length - 1] === q) {
      return v.slice(1, -1);
    }
  }
  return v;
}

/** A label of the ontology-definition form `prefix__Name` (D9 naming). */
const TBOX_LABEL_RE = /^[a-z][A-Za-z0-9]*__[A-Za-z]/;

/** `YYYYmmdd-HHMMSS` in local time — the collision suffix in the trash. */
function stamp(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-` +
    `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  );
}

/** The filesystem calls `moveToTrash` makes — injectable so tests can force the fallback paths. */
export interface TrashFsOps {
  link: (src: string, dest: string) => void;
  copyExclusive: (src: string, dest: string) => void;
  unlink: (p: string) => void;
}

export const REAL_FS_OPS: TrashFsOps = {
  link: (src, dest) => linkSync(src, dest),
  copyExclusive: (src, dest) =>
    copyFileSync(src, dest, fsConstants.COPYFILE_EXCL),
  unlink: (p) => unlinkSync(p),
};

/**
 * Move `source` to `<vault>/.trash/<vaultRelative>` WITHOUT ever overwriting:
 * the destination is claimed atomically (`link`, or — across filesystems —
 * `copyFile` with COPYFILE_EXCL; both fail on an existing name), and a taken
 * name gets the `.<stamp>` suffix, then `-2`, `-3`, … Returns the
 * vault-relative trash path.
 *
 * ⛔ If removing the source fails after the trash entry was created, the trash
 * entry is removed again and the error names that: the file is never left in
 * both places under a "deleted" report.
 */
export function moveToTrash(
  vaultPath: string,
  vaultRelative: string,
  source: string,
  now: Date,
  ops: TrashFsOps = REAL_FS_OPS,
): string {
  const relDir = dirname(vaultRelative);
  const file = basename(vaultRelative);
  const ext = file.toLowerCase().endsWith(".md") ? ".md" : "";
  const stem = ext ? file.slice(0, -ext.length) : file;
  const targetDir = join(vaultPath, TRASH_DIR, relDir);
  mkdirSync(targetDir, { recursive: true });
  const candidates = [file, `${stem}.${stamp(now)}${ext}`];
  for (let attempt = 0; attempt < 1000; attempt++) {
    const name =
      attempt < candidates.length
        ? candidates[attempt]
        : `${stem}.${stamp(now)}-${attempt}${ext}`;
    const dest = join(targetDir, name);
    try {
      try {
        ops.link(source, dest);
      } catch (linkErr) {
        const code = (linkErr as NodeJS.ErrnoException).code;
        if (code === "EEXIST") throw linkErr;
        // Another filesystem (a mount reached through a symlink) or a
        // filesystem without hard links: copy, still refusing to overwrite.
        ops.copyExclusive(source, dest);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    const destRel = relative(vaultPath, dest).split(pathSep).join("/");
    try {
      ops.unlink(source);
    } catch (unlinkErr) {
      const code = (unlinkErr as NodeJS.ErrnoException).code ?? "error";
      if (code === "ENOENT") {
        // The source vanished between claiming the trash name and removing it
        // (another process deleted it): the trash entry is now the only copy,
        // so it is kept and named — rolling it back would destroy the content.
        throw new Error(
          `${vaultRelative} disappeared while it was being deleted (ENOENT); its copy is kept in ${destRel}.`,
        );
      }
      let rolledBack = true;
      try {
        ops.unlink(dest);
      } catch {
        rolledBack = false;
      }
      throw new Error(
        rolledBack
          ? `Could not remove ${vaultRelative} (${code}); the copy placed in ${destRel} was removed again. Nothing was deleted.`
          : `Could not remove ${vaultRelative} (${code}), and the copy placed in ${destRel} could not be removed either — the file now exists in both places; delete ${destRel} by hand.`,
      );
    }
    return destRel;
  }
  throw new Error(
    `No free name for ${vaultRelative} in ${TRASH_DIR}/ after 1000 attempts`,
  );
}

/**
 * `delete-asset <path>` — move an existing asset into the vault's trash
 * (`<vault>/.trash/<path>`) when nothing in THIS vault refers to it.
 * Requirement 8fe9d75d-2faf-4add-b75f-a3accecd6602, RFC 118592f5 step 1 in the
 * founder's clarification of 2026-12-03.
 *
 * ⛔ A root verb on purpose, NOT a homoiconic `exocmd__Command`: the founder
 * decided "no button, CLI command only" — an explicit exception to the
 * CLI↔plugin parity invariant. A command bound to a class would render a
 * button on every asset in the plugin, desktop and phone.
 *
 * Refusals (nothing moved, exit 5): incoming references from this vault
 * (counted, up to five named); an ontology definition (label `prefix__Name` —
 * such assets are referenced by forms the search cannot see: a frontmatter
 * key, an IRI inside SPARQL text, the engine's code); a path inside a repo
 * listed in `.exocortex/exosync-pull-only` (the next pull would restore it).
 * There is no `--force`: no decision was made to have one.
 *
 * Sync is untouched: for the mounted repo the move is an ordinary local
 * deletion that `exosync sync` / `push` sends; `.trash/` itself lies outside
 * `assetspaces/` and is never synced (nor read into the graph — the vault walk
 * skips hidden directories).
 */
export function deleteAssetCommand(): Command {
  return new Command("delete-asset")
    .description(
      "Move an existing asset into the vault's trash (<vault>/.trash/<path>) when no file of THIS vault refers to it (its uid, a wikilink by path, file name, label or alias, or a markdown link to the file). Refuses (exit 5, nothing moved) when it is referenced, when it is an ontology definition (label prefix__Name) or when its repo is pull-only. Requires --yes (or --dry-run to only check). The deletion reaches the remote with the next `exosync push` or `exosync sync` (exosync-parity lists it as deferred-local-delete until then) and other devices drop the file on their next pull. No button in the plugin — CLI only. Requirement 8fe9d75d.",
    )
    .argument("<path>", "Vault-relative path to the asset to delete")
    .option("--vault <path>", "Path to Obsidian vault", process.cwd())
    .option("--yes", "Confirm the deletion (required unless --dry-run)")
    .option("--dry-run", "Run every check and print the plan; move nothing")
    .option("--json", "Print the result as JSON")
    .action(async (pathArg: string, options: DeleteAssetOptions) => {
      guardStdioAgainstClosedReader();
      try {
        const vaultPath = resolve(options.vault);
        if (!existsSync(vaultPath)) {
          throw new VaultNotFoundError(vaultPath);
        }

        const targetPath = resolve(vaultPath, pathArg);
        const vaultRelative = relative(vaultPath, targetPath);
        if (
          vaultRelative === "" ||
          vaultRelative === ".." ||
          vaultRelative.startsWith(`..${pathSep}`) ||
          isAbsolute(vaultRelative)
        ) {
          throw new Error(
            `Target is outside the vault: ${pathArg} (vault: ${vaultPath})`,
          );
        }
        const segments = vaultRelative.split(pathSep);
        if (segments.some((s) => s.startsWith("."))) {
          throw new Error(
            `Target is inside a hidden directory (not part of the vault graph): ${vaultRelative}`,
          );
        }

        if (!options.yes && !options.dryRun) {
          throw new InvalidArgumentsError(
            `delete-asset moves ${vaultRelative} to ${TRASH_DIR}/ — pass --yes to confirm, or --dry-run to only check. Nothing was moved.`,
            "Add --yes to delete, or --dry-run to only run the checks",
          );
        }

        // Read-then-catch: no exists()/read() window (js/file-system-race).
        let original: string;
        try {
          original = readFileSync(targetPath, "utf-8");
        } catch (readError) {
          const code = (readError as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") {
            throw new Error(`Target file not found: ${pathArg}`);
          }
          if (code === "EISDIR") {
            throw new Error(`Target is a directory, not an asset: ${pathArg}`);
          }
          throw readError;
        }

        const fm = new FrontmatterService().parseObject(original);
        const uidRaw = fm?.["exo__Asset_uid"];
        const uid = typeof uidRaw === "string" ? unquote(uidRaw) : "";
        if (uid.length === 0) {
          throw new Error(
            `Not a vault asset (no exo__Asset_uid in its frontmatter): ${vaultRelative}. delete-asset only deletes assets.`,
          );
        }
        const labelRaw = fm?.["exo__Asset_label"];
        const label = typeof labelRaw === "string" ? unquote(labelRaw) : null;
        const aliasesRaw = fm?.["aliases"];
        const aliases = Array.isArray(aliasesRaw)
          ? aliasesRaw.map(unquote)
          : typeof aliasesRaw === "string"
            ? [unquote(aliasesRaw)]
            : [];

        if (label !== null && TBOX_LABEL_RE.test(label)) {
          throw new DeleteAssetRefusedError(
            `Refusing to delete ${vaultRelative}: "${label}" is an ontology definition (label prefix__Name). Definitions are referenced by forms this check cannot see — a frontmatter key, an IRI in SPARQL text, the engine's code — so delete-asset does not remove them.`,
            { path: vaultRelative, uid, label },
          );
        }

        const repo = pullOnlyRepoOf(vaultPath, segments);
        if (repo !== null) {
          throw new DeleteAssetRefusedError(
            `Refusing to delete ${vaultRelative}: its repo ${repo} is pull-only on this device (${PULL_ONLY_LIST_PATH}) — the next pull would restore the file, so the deletion would never reach the remote.`,
            { path: vaultRelative, uid, repo },
          );
        }

        const refs = findIncomingReferences(
          vaultPath,
          vaultRelative,
          uid,
          label,
          aliases,
        );
        if (refs.length > 0) {
          const shown = refs
            .slice(0, REFUSAL_LIST_LIMIT)
            .map((r) => `  - ${r.path} (${r.kind === "uid" ? "uid" : "link by name"})`)
            .join("\n");
          const more =
            refs.length > REFUSAL_LIST_LIMIT
              ? `\n  … and ${refs.length - REFUSAL_LIST_LIMIT} more`
              : "";
          throw new DeleteAssetRefusedError(
            `Refusing to delete ${vaultRelative}: ${refs.length} file(s) of this vault refer to it:\n${shown}${more}\nNothing was moved. Remove the references first, or archive the asset instead.`,
            {
              path: vaultRelative,
              uid,
              referencingFiles: refs.length,
              references: refs.slice(0, REFUSAL_LIST_LIMIT),
            },
          );
        }

        const relPosix = vaultRelative.split(pathSep).join("/");
        if (options.dryRun) {
          const plannedTrash = `${TRASH_DIR}/${relPosix}`;
          if (options.json) {
            process.stdout.write(
              JSON.stringify({
                path: relPosix,
                uid,
                label,
                dryRun: true,
                deleted: false,
                referencingFiles: 0,
                trashPath: plannedTrash,
              }) + "\n",
            );
          } else {
            process.stdout.write(
              `DRY RUN: ${relPosix} has no references in this vault and would be moved to ${plannedTrash} (a taken name gets a time suffix). Nothing was moved.\n`,
            );
          }
          return;
        }

        const trashPath = moveToTrash(
          vaultPath,
          vaultRelative,
          targetPath,
          new Date(),
        );
        if (options.json) {
          process.stdout.write(
            JSON.stringify({
              path: relPosix,
              uid,
              label,
              dryRun: false,
              deleted: true,
              referencingFiles: 0,
              trashPath,
            }) + "\n",
          );
        } else {
          process.stdout.write(
            `✅ Deleted ${relPosix} → ${trashPath} (no references in this vault). The next exosync sync/push sends the deletion.\n`,
          );
        }
      } catch (error) {
        ErrorHandler.handle(error as Error);
      }
    });
}

/**
 * `owner/repo` when the target lies in a mounted repo
 * (`assetspaces/<owner>/<repo>/…`) that the device-local pull-only list names,
 * else `null`. A malformed list throws (`PullOnlyListError`) — an unreadable
 * protection list must refuse the command, never silently drop the protection.
 */
function pullOnlyRepoOf(vaultPath: string, segments: string[]): string | null {
  if (segments.length < 4 || segments[0] !== "assetspaces") return null;
  let text: string;
  try {
    text = readFileSync(join(vaultPath, PULL_ONLY_LIST_PATH), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const key = `${segments[1]}/${segments[2].replace(/\.git$/i, "")}`.toLowerCase();
  const hit = parsePullOnlyList(text).some((e) => e.key === key);
  return hit ? `${segments[1]}/${segments[2]}` : null;
}
