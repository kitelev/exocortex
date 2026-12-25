import type { App } from "obsidian";

/**
 * RFC daa1988f Ч2 (review r1 MEDIUM-3 of PR-2) — save, then close, every open
 * editor of a file under `folders`, before a profile switch moves those
 * folders. Obsidian writes an edited note about two seconds after the last
 * keystroke: a folder moved before that loses the text typed since, and the
 * editor would write it back on its old path. Works the same on the desktop
 * and on the iPhone (workspace leaves only).
 *
 * @returns the files whose save failed — their folders must not be touched.
 */
export async function closeEditorsUnder(app: App, folders: readonly string[]): Promise<string[]> {
  const under = (p: string): boolean => folders.some((d) => p === d || p.startsWith(`${d}/`));
  const open: Array<{ leaf: { detach(): void; view: unknown }; path: string }> = [];
  app.workspace.iterateAllLeaves((leaf) => {
    const file = (leaf.view as { file?: { path?: unknown } | null } | null)?.file;
    if (typeof file?.path === "string" && under(file.path)) open.push({ leaf, path: file.path });
  });
  const failed: string[] = [];
  for (const { leaf, path } of open) {
    const view = leaf.view as { save?: () => Promise<void> };
    try {
      if (typeof view.save === "function") await view.save();
      leaf.detach();
    } catch {
      failed.push(path);
    }
  }
  return failed;
}
