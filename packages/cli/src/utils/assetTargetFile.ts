import * as fs from "fs";
import * as path from "path";

/**
 * Bug 8898e792 — why a FILE named as the target of `card` / `resolve-buttons`
 * is not a vault asset, or `null` when it is one.
 *
 * The answer mirrors the vault loader (`FileSystemVaultAdapter.getAllFiles`),
 * which decides what an asset is:
 * - only names ending in `.md` (case-sensitive, as the loader's filter) are
 *   loaded — `x.png`, `x.canvas`, `x.MD` are not assets;
 * - a symbolic link to a FILE is never followed by the walk (only directory
 *   links leading out of the vault are) — whatever its target, inside the
 *   vault or outside it. Before this check a link to a file outside the vault
 *   passed the lexical boundary test and the command read that outside file.
 *
 * `lstat` looks at the last path component only: a target inside a linked
 * folder (an `assetspaces` link the walk follows) is a regular file and stays
 * an asset. Existence and the file/folder kind are judged by the callers
 * before this (a missing path or a folder is refused there).
 */
export function nonAssetFileReason(
  vaultRoot: string,
  vaultRelative: string,
): string | null {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(path.join(vaultRoot, vaultRelative));
  } catch {
    return null;
  }
  if (stats.isSymbolicLink()) {
    return "a symbolic link, not a vault asset file";
  }
  if (!vaultRelative.endsWith(".md")) {
    return "not a .md file";
  }
  return null;
}
