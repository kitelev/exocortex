/**
 * RFC daa1988f Ч2 (review r1 MEDIUM-3 of PR-2) — before a profile switch moves
 * a folder, its open editors are saved and closed; a failed save is reported.
 */
import type { App } from "obsidian";
import { closeEditorsUnder } from "../../../../src/infrastructure/adapters/closeEditorsUnder";

function appWith(leaves: Array<{ path: string | null; save?: () => Promise<void> }>) {
  const log: string[] = [];
  const made = leaves.map((l) => ({
    view: {
      file: l.path === null ? null : { path: l.path },
      ...(l.save !== undefined
        ? {
            save: async () => {
              log.push(`save:${l.path}`);
              await l.save?.();
            },
          }
        : {}),
    },
    detach: () => log.push(`detach:${l.path}`),
  }));
  const app = {
    workspace: { iterateAllLeaves: (cb: (leaf: unknown) => void) => made.forEach(cb) },
  } as unknown as App;
  return { app, log };
}

describe("closeEditorsUnder", () => {
  it("CE1 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 saves, then closes, only the editors of files under the folders", async () => {
    const { app, log } = appWith([
      { path: "assetspaces/k/a/x.md", save: async () => undefined },
      { path: "assetspaces/k/ab/y.md", save: async () => undefined },
      { path: null },
      { path: "notes/z.md", save: async () => undefined },
    ]);

    expect(await closeEditorsUnder(app, ["assetspaces/k/a"])).toEqual([]);

    expect(log).toEqual(["save:assetspaces/k/a/x.md", "detach:assetspaces/k/a/x.md"]);
  });

  it("CE2 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a failed save is reported and its editor stays open", async () => {
    const { app, log } = appWith([
      {
        path: "assetspaces/k/a/x.md",
        save: async () => {
          throw new Error("EIO");
        },
      },
    ]);

    expect(await closeEditorsUnder(app, ["assetspaces/k/a"])).toEqual(["assetspaces/k/a/x.md"]);

    expect(log).toEqual(["save:assetspaces/k/a/x.md"]);
  });

  it("CE3 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a side panel that follows a file under the folder stays open (review r2 LOW-1)", async () => {
    const detached: string[] = [];
    const app = {
      workspace: {
        iterateAllLeaves: (cb: (leaf: unknown) => void) =>
          [
            { view: { file: { path: "assetspaces/k/a/x.md" }, navigation: false }, detach: () => detached.push("outline") },
            { view: { file: { path: "assetspaces/k/a/x.md" }, navigation: true, save: async () => undefined }, detach: () => detached.push("editor") },
          ].forEach(cb),
      },
    } as unknown as App;

    expect(await closeEditorsUnder(app, ["assetspaces/k/a"])).toEqual([]);
    expect(detached).toEqual(["editor"]);
  });
});
