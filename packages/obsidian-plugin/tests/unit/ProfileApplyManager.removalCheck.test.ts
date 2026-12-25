/**
 * @jest-environment node
 *
 * RFC daa1988f Ч2 (req 9000c1d8, leaf b34d65de) — a REST profile switch of the
 * plugin removes only folders that hold no file not on the remote.
 *
 *  - RC1..RC5   the check before the confirm card: a folder with an edit, with
 *               no base, a file sync never sends (proven by the remote tree, or
 *               not), a descriptor whose host cannot be read — refused before
 *               any change; a clean folder is removed.
 *  - RC6..RC8   the recheck right before the removal and of the moved copy; the
 *               removal through `.exocortex/removing/`.
 *  - RC9..RC13  the sweep of `.exocortex/removing/` before a switch.
 *  - RC14/RC15  review MEDIUM-3 of PR #4774: the rollback keeps a folder this
 *               run downloaded once it holds an edit.
 *  - RC16       review LOW-9: a REST `apply-failed` closes the journal window.
 *  - RC17       review r3 L1: a folder another target descriptor needs stays.
 *
 * Driven through the REAL `RestAssetSpaceMount` and the REAL core removal check
 * over an in-memory `vault.adapter` (the harness of the rollback axes).
 */
import {
  A,
  DUP,
  FLOOR,
  NEW,
  OCCUPANT,
  REMOTE_A,
  R_X,
  type MemFs,
  blobOf,
  filesUnder,
  gone,
  setup,
  watermarkOf,
  write,
  wrap,
} from "./helpers/restApplyHarness";

const SHA = "a".repeat(40);
const CI_YML = "on: push\n";
const REMOVING = ".exocortex/removing";

/** Nothing under `.exocortex/removing/` — no copy, no empty folder. */
const removingEmpty = (h: { fs: { files: Map<string, string>; dirs: Set<string> } }): boolean =>
  ![...h.fs.files.keys(), ...h.fs.dirs].some((p) => p === REMOVING || p.startsWith(`${REMOVING}/`));

/** A pending copy of `repo` with the record of the watermark at its move. */
async function pendingWithRecord(
  h: { fs: MemFs },
  repo: string,
  time: number,
  lastSyncedSha: string | null,
  files: Record<string, string>,
): Promise<void> {
  const copy = `${REMOVING}/kitelev/${repo}.pending-2147483647-${time}`;
  await seed(h as never, copy, files);
  await write(
    h.fs,
    `${copy}.json`,
    JSON.stringify({ version: 1, repoKey: `kitelev/${repo}#main`, lastSyncedSha, movedAt: "2026-12-25T00:00:00.000Z" }),
  );
}

/** A is mounted with `x.md` as the remote has it; its watermark says so. */
async function mountedA(extra: Record<string, string> = {}) {
  const wm = await watermarkOf(SHA, { "x.md": "remote\n" });
  return { wm, files: { "x.md": "remote\n", ...extra } };
}

async function seed(h: { fs: never }, folder: string, files: Record<string, string>): Promise<void> {
  for (const [p, text] of Object.entries(files)) await write(h.fs, `${folder}/${p}`, text);
}

describe("RFC daa1988f Ч2 — the REST switch of the plugin removes only folders that hold nothing unsent", () => {
  it("RC1 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder with an edit not on the remote refuses the whole switch before the confirm card", async () => {
    const { wm, files } = await mountedA({ "mine.md": "my edit\n" });
    const h = setup({ includes: [NEW.uid], remote: { "exoas-new": R_X }, removal: { watermarks: { "exoas-a": wm } } });
    await seed(h as never, A.folder, files);

    const err = await h.run();

    expect(err).toContain("Apply refused — no asset space changed: remove-refused: kitelev/exoas-a holds 1 file(s) not on the remote: mine.md (added)");
    expect(err).toContain('push the edits first ("Exocortex: Sync")');
    expect(h.confirms()).toBe(0);
    expect(h.fetches).toEqual([]);
    expect(filesUnder(h.fs, A.folder)).toEqual(files);
    expect(gone(h.fs, NEW.folder)).toBe(true);
    expect(h.journal()).toEqual([]);
  });

  it("RC2 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder with no watermark refuses: sync first, then repeat the switch", async () => {
    const h = setup({ includes: [], removal: { watermarks: {} } });
    await seed(h as never, A.folder, { "x.md": "remote\n" });

    const err = await h.run();

    expect(err).toContain(
      'remove-refused: kitelev/exoas-a — no watermark and no stored revision of its mount base, so nothing shows it holds no unsent edits; run "Exocortex: Sync" first, then repeat the switch',
    );
    expect(h.confirms()).toBe(0);
    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "remote\n" });
  });

  it("RC3 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder that matches its watermark is removed through .exocortex/removing/, the check shown before the card", async () => {
    const { wm, files } = await mountedA();
    let checkedBeforeCard = false;
    const h = setup({
      includes: [],
      removal: { watermarks: { "exoas-a": wm } },
      duringConfirmDo: async () => {
        checkedBeforeCard = h.progress.some((e) => e.op === "check" && e.as === A.uid);
      },
    });
    await seed(h as never, A.folder, files);

    expect(await h.run()).toBeNull();

    expect(checkedBeforeCard).toBe(true);
    expect(gone(h.fs, A.folder)).toBe(true);
    expect(removingEmpty(h)).toBe(true);
    expect(h.journal().map((e) => e.phase)).toContain("phase2-destroyed");
    expect(h.treeRequests).toEqual([]);
  });

  it("RC4 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a file sync never sends is removed once the remote tree of the base shows it", async () => {
    const { wm, files } = await mountedA({ ".github/workflows/ci.yml": CI_YML });
    const tree = [
      { path: "x.md", blobSha: await blobOf("remote\n") },
      { path: ".github/workflows/ci.yml", blobSha: await blobOf(CI_YML) },
    ];
    const h = setup({ includes: [], removal: { watermarks: { "exoas-a": wm }, trees: { [SHA]: tree } } });
    await seed(h as never, A.folder, files);

    expect(await h.run()).toBeNull();

    expect(h.treeRequests).toEqual([`kitelev/exoas-a@${SHA}`]);
    expect(gone(h.fs, A.folder)).toBe(true);
  });

  it("RC4b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a file sync never sends refuses when the remote tree cannot be read", async () => {
    const { wm, files } = await mountedA({ ".github/workflows/ci.yml": CI_YML });
    const h = setup({ includes: [], removal: { watermarks: { "exoas-a": wm }, trees: {} } });
    await seed(h as never, A.folder, files);

    const err = await h.run();

    expect(err).toContain("remove-refused: kitelev/exoas-a holds 1 file(s) not on the remote: .github/workflows/ci.yml (not-synced)");
    expect(err).toContain("move away the files sync never sends");
    expect(err).toContain(`the remote tree of ${SHA.slice(0, 12)} could not be read`);
    expect(filesUnder(h.fs, A.folder)).toEqual(files);
  });

  it("RC5 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a descriptor whose source host cannot be read refuses (no watermark can be matched to it)", async () => {
    const { wm, files } = await mountedA();
    const h = setup({
      includes: [],
      removal: { watermarks: { "exoas-a": wm } },
      descriptors: [...FLOOR, { ...A, source: "https://github.com\\@/kitelev/exoas-a" }],
    });
    await seed(h as never, A.folder, files);

    const err = await h.run();

    expect(err).toContain(`remove-refused: kitelev/exoas-a — its descriptor (${A.uid}) names no source address whose host can be read`);
    expect(h.confirms()).toBe(0);
    expect(filesUnder(h.fs, A.folder)).toEqual(files);
  });

  it("RC6 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 an edit made while the confirm card is open stops the removal of that folder", async () => {
    const { wm, files } = await mountedA();
    const h = setup({
      includes: [NEW.uid],
      remote: { "exoas-new": R_X },
      removal: { watermarks: { "exoas-a": wm } },
      duringConfirm: [{ path: `${A.folder}/late.md`, content: "written after the check\n" }],
    });
    await seed(h as never, A.folder, files);

    const err = await h.run();

    expect(err).toContain(`"${A.folder}" was not removed: 1 file(s) not on the remote appeared after the check — late.md (added)`);
    expect(filesUnder(h.fs, A.folder)).toEqual({ ...files, "late.md": "written after the check\n" });
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "x.md": "remote\n" });
    expect(removingEmpty(h)).toBe(true);
  });

  it("RC7 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a write that lands in the moved copy moves it back onto its mount path", async () => {
    const { wm, files } = await mountedA();
    const h = setup({ includes: [], removal: { watermarks: { "exoas-a": wm } } });
    await seed(h as never, A.folder, files);
    wrap(h.fs, "rename", async (real, ...args) => {
      const [from, to] = args as unknown as [string, string];
      await (real as unknown as (a: string, b: string) => Promise<void>)(from, to);
      if (from === A.folder) await write(h.fs, `${to}/raced.md`, "landed in the moved copy\n");
    });

    const err = await h.run();

    expect(err).toContain(`"${A.folder}" was moved back: 1 file(s) not on the remote appeared while it was being removed — raced.md (added)`);
    expect(filesUnder(h.fs, A.folder)).toEqual({ ...files, "raced.md": "landed in the moved copy\n" });
    expect(removingEmpty(h)).toBe(true);
  });

  it("RC7b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder that appears on the mount path during the removal keeps both, the copy unchecked", async () => {
    const { wm, files } = await mountedA();
    const h = setup({ includes: [], removal: { watermarks: { "exoas-a": wm } } });
    await seed(h as never, A.folder, files);
    let moved = "";
    wrap(h.fs, "rename", async (real, ...args) => {
      const [from, to] = args as unknown as [string, string];
      await (real as unknown as (a: string, b: string) => Promise<void>)(from, to);
      if (from === A.folder) {
        moved = to;
        await write(h.fs, `${A.folder}/new.md`, OCCUPANT);
      }
    });

    const err = await h.run();

    expect(err).toContain(`a new folder appeared at "${A.folder}" while its copy at "${moved}" was being checked; both are kept`);
    expect(filesUnder(h.fs, A.folder)).toEqual({ "new.md": OCCUPANT });
    expect(moved).toMatch(/\.pending-\d+-\d+$/);
    expect(filesUnder(h.fs, moved)).toEqual(files);
  });

  it("RC8 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a stop between the move and the delete never leaves a partial folder on the mount path", async () => {
    const { wm, files } = await mountedA({ "y.md": "remote y\n" });
    wm.files.push({ path: "y.md", blobSha: await blobOf("remote y\n") });
    const h = setup({ includes: [], removal: { watermarks: { "exoas-a": wm } } });
    await seed(h as never, A.folder, files);
    // The delete of the checked copy stops half way: one file is gone.
    wrap(h.fs, "rmdir", async (_real, ...args) => {
      const [p] = args as unknown as [string];
      const first = [...h.fs.files.keys()].find((k) => k.startsWith(`${p}/`));
      if (first !== undefined) h.fs.files.delete(first);
      throw new Error("EIO: interrupted (injected)");
    });

    expect(await h.run()).toBeNull();

    expect(gone(h.fs, A.folder)).toBe(true);
    // The copy carries this process's id (the CLI leaves it alone while it runs).
    const left = [...h.fs.dirs].filter((d) =>
      new RegExp(`^\\.exocortex/removing/kitelev/exoas-a\\.checked-${process.pid}-\\d+$`).test(d),
    );
    expect(left).toHaveLength(1);
    expect(h.notes.join("\n")).toContain(`could not be deleted from .exocortex/removing/ and are deleted by the next switch: "${left[0]}"`);
  });

  it("RC9 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 the sweep deletes a checked copy and moves a pending copy back while its watermark is unchanged", async () => {
    const h = setup({ includes: [], removal: { watermarks: {} } });
    await write(h.fs, `${REMOVING}/kitelev/exoas-a.checked-2147483647-1/x.md`, "remote\n");
    await pendingWithRecord(h, "exoas-new", 2, null, { "mine.md": "unchecked\n" });

    const notes = await h.mgr.sweepRemovalLeftovers();

    expect(notes.join("\n")).toContain(`removed the rest of an interrupted removal: ${REMOVING}/kitelev/exoas-a.checked-2147483647-1`);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "mine.md": "unchecked\n" });
    expect(removingEmpty(h)).toBe(true);
  });

  it("RC9c @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a pending copy older than the watermark is not moved back; one holding a file not on the remote goes to .exocortex/kept/ (review r2 B4)", async () => {
    const h = setup({ includes: [], removal: { watermarks: { "exoas-new": await watermarkOf("b".repeat(40), {}) } } });
    await pendingWithRecord(h, "exoas-new", 2, SHA, { "x.md": "old\n" });

    const notes = await h.mgr.sweepRemovalLeftovers();

    const text = notes.join("\n");
    expect(text).toContain(
      `(the repository was synced since the move (watermark ${SHA.slice(0, 12)} then, ${"b".repeat(12)} now)); it holds 1 file(s) not on the remote and was moved to .exocortex/kept/kitelev/exoas-new-`,
    );
    expect(gone(h.fs, NEW.folder)).toBe(true);
    expect(gone(h.fs, `${REMOVING}/kitelev/exoas-new.pending-2147483647-2`)).toBe(true);
    const kept = [...h.fs.files.keys()].filter((k) => k.startsWith(".exocortex/kept/kitelev/exoas-new-"));
    expect(kept.map((k) => k.slice(k.lastIndexOf("/") + 1))).toEqual(["x.md"]);
  });

  it("RC9d @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 two pending copies of one repository: neither is moved back (review r1 HIGH-2, Q7)", async () => {
    const h = setup({ includes: [], removal: { watermarks: {} } });
    await pendingWithRecord(h, "exoas-new", 5, null, { "x.md": "copy of time 5\n" });
    await pendingWithRecord(h, "exoas-new", 9, null, { "x.md": "copy of time 9\n" });

    const notes = await h.mgr.sweepRemovalLeftovers();

    expect(notes.join("\n")).toContain("there are several unchecked copies of kitelev/exoas-new");
    expect(gone(h.fs, NEW.folder)).toBe(true);
  });

  it("RC9e @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a pending copy with no record of the watermark is not moved back", async () => {
    const h = setup({ includes: [], removal: { watermarks: {} } });
    await write(h.fs, `${REMOVING}/kitelev/exoas-new.pending-2147483647-2/mine.md`, "unchecked\n");

    const notes = await h.mgr.sweepRemovalLeftovers();

    expect(notes.join("\n")).toContain("no record of the repository's watermark at the move was found next to it");
    expect(gone(h.fs, NEW.folder)).toBe(true);
  });

  it("RC9b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a checked copy left by this very process is deleted by its next sweep", async () => {
    const h = setup({ includes: [] });
    await write(h.fs, `${REMOVING}/kitelev/exoas-a.checked-${process.pid}-1/x.md`, "remote\n");

    await h.mgr.sweepRemovalLeftovers();

    expect(removingEmpty(h)).toBe(true);
  });

  it("RC10 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a pending copy that cannot be moved back but holds nothing beyond the watermark is deleted (review r2 B4)", async () => {
    const h = setup({ includes: [], removal: { watermarks: { "exoas-new": await watermarkOf("b".repeat(40), { "x.md": "remote\n" }) } } });
    // No record next to it: whether it is newer than the watermark is unknown.
    await seed(h as never, `${REMOVING}/kitelev/exoas-new.pending-2147483647-2`, { "x.md": "remote\n" });

    const notes = await h.mgr.sweepRemovalLeftovers();

    expect(notes.join("\n")).toContain("it holds nothing that is not on the remote and was deleted");
    expect(gone(h.fs, NEW.folder)).toBe(true);
    expect(gone(h.fs, `${REMOVING}/kitelev/exoas-new.pending-2147483647-2`)).toBe(true);
    expect([...h.fs.files.keys()].filter((k) => k.startsWith(".exocortex/"))).toEqual([]);
  });

  it("RC11 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a pending copy whose mount path is occupied goes to .exocortex/kept/, the occupant stays, both named (review r2 B4)", async () => {
    const h = setup({ includes: [] });
    await write(h.fs, `${REMOVING}/kitelev/exoas-new.pending-2147483647-2/mine.md`, "unchecked\n");
    await write(h.fs, `${NEW.folder}/o.md`, OCCUPANT);

    const notes = await h.mgr.sweepRemovalLeftovers();

    const text = notes.join("\n");
    expect(text).toContain(`(${NEW.folder} is there again); it could not be checked and was moved to .exocortex/kept/kitelev/exoas-new-`);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "o.md": OCCUPANT });
    const kept = [...h.fs.files.entries()].filter(([k]) => k.startsWith(".exocortex/kept/kitelev/exoas-new-"));
    expect(kept.map(([k, v]) => [k.slice(k.lastIndexOf("/") + 1), v])).toEqual([["mine.md", "unchecked\n"]]);
  });

  it("RC30 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a pending copy of a repository that has no watermark now goes to .exocortex/kept/ as unchecked, never deleted (matrix of PR-2, PM37)", async () => {
    const h = setup({ includes: [], removal: { watermarks: {} } });
    await write(h.fs, `${REMOVING}/kitelev/exoas-new.pending-2147483647-2/mine.md`, "unchecked\n");

    const notes = await h.mgr.sweepRemovalLeftovers();

    expect(notes.join("\n")).toContain("it could not be checked and was moved to .exocortex/kept/kitelev/exoas-new-");
    const kept = [...h.fs.files.entries()].filter(([k]) => k.startsWith(".exocortex/kept/kitelev/exoas-new-"));
    expect(kept.map(([k, v]) => [k.slice(k.lastIndexOf("/") + 1), v])).toEqual([["mine.md", "unchecked\n"]]);
    expect(removingEmpty(h)).toBe(true);
  });

  it("RC31 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a removal abandoned before its move moves nothing: the folder never leaves its mount path (matrix of PR-2, N16)", async () => {
    const { wm, files } = await mountedA();
    const h = setup({ includes: [], removal: { watermarks: { "exoas-a": wm } } });
    await seed(h as never, A.folder, files);
    let release: () => void = () => undefined;
    let reach: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    let held = false;
    let movedAfter = 0;
    wrap(h.fs, "rename", async (real, ...args) => {
      const [from] = args as unknown as [string, string];
      if (held && from === A.folder) movedAfter++;
      return (real as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
    });
    wrap(h.fs, "write", async (real, ...args) => {
      const [p] = args as unknown as [string];
      if (!held && p.startsWith(`${REMOVING}/kitelev/exoas-a.pending-`) && p.endsWith(".json")) {
        held = true;
        reach();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return (real as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
    });

    const run = h.run();
    await reached;
    h.mgr.abandonRuns();
    release();
    await run;
    await new Promise((r) => setTimeout(r, 20));

    expect(movedAfter).toBe(0);
    expect(filesUnder(h.fs, A.folder)).toEqual(files);
  });

  it("RC12 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a copy of a removal still running in another process is left alone", async () => {
    const h = setup({ includes: [] });
    // The parent of this test process is alive and is not this process.
    const other = process.ppid;
    await write(h.fs, `${REMOVING}/kitelev/exoas-a.checked-${other}-1/x.md`, "remote\n");

    const notes = await h.mgr.sweepRemovalLeftovers();

    expect(notes.join("\n")).toContain(`belongs to a removal still running (process ${other})`);
    expect(filesUnder(h.fs, `${REMOVING}/kitelev/exoas-a.checked-${other}-1`)).toEqual({ "x.md": "remote\n" });
  });

  it("RC13 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 the switch sweeps before it plans: a pending copy is back before the plan reads the mount state", async () => {
    const { wm } = await mountedA();
    const h = setup({ includes: [A.uid], remote: { "exoas-a": REMOTE_A }, removal: { watermarks: { "exoas-a": wm } } });
    await pendingWithRecord(h, "exoas-a", 2, SHA, { "x.md": "remote\n" });

    expect(await h.run()).toBeNull();

    // A is mounted again from its own copy: nothing was downloaded.
    expect(h.fetches).toEqual([]);
    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "remote\n" });
    expect(removingEmpty(h)).toBe(true);
  });

  it("RC14 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 the rollback keeps a folder this run downloaded once it holds an edit (review MEDIUM-3, P3)", async () => {
    const h = setup({
      includes: [A.uid, NEW.uid],
      remote: {
        "exoas-a": REMOTE_A,
        "exoas-new": {
          fail: "network mount failed (injected)",
          during: async (fs) => {
            await write(fs, `${A.folder}/mine.md`, "an edit made while NEW downloaded\n");
          },
        },
      },
      removal: { watermarks: {} },
    });

    expect(await h.run()).toMatch(/network mount failed/);

    // Review r1 HIGH-1 of PR-2 — the edited download leaves the mount path
    // whole, to `.exocortex/kept/`, named.
    expect(gone(h.fs, A.folder)).toBe(true);
    const kept = [...h.fs.dirs].filter((d) => /^\.exocortex\/kept\/kitelev\/exoas-a-\d+$/.test(d));
    expect(kept).toHaveLength(1);
    expect(filesUnder(h.fs, kept[0])).toEqual({ "a.md": "remote a\n", "mine.md": "an edit made while NEW downloaded\n" });
    expect(h.notes.join("\n")).toContain(
      `"${A.folder}" (mine.md (added)) — kept at "${kept[0]}"`,
    );
    expect(removingEmpty(h)).toBe(true);
  });

  it("RC15 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 the rollback still removes a download nobody touched", async () => {
    const h = setup({
      includes: [A.uid, NEW.uid],
      remote: { "exoas-a": REMOTE_A, "exoas-new": { fail: "network mount failed (injected)" } },
      removal: { watermarks: {} },
    });

    expect(await h.run()).toMatch(/network mount failed/);

    expect(gone(h.fs, A.folder)).toBe(true);
    expect(removingEmpty(h)).toBe(true);
  });

  it("RC16 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a failed REST switch closes the journal window: the restart resumes nothing (review LOW-9, P9)", async () => {
    const h = setup({ includes: [NEW.uid], duringConfirm: [{ path: `${NEW.folder}/o.md`, content: OCCUPANT }] });
    expect(await h.run()).not.toBeNull();
    expect(h.journal().map((e) => e.phase)).toContain("apply-failed");

    const r = await h.mgr.recoverIncompleteSwitch();

    expect(r.resumed).toBe(false);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "o.md": OCCUPANT });
  });

  it("RC17b @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a folder that a descriptor of the target set needs is not parked for its soft-edge twin (review r3 L1)", async () => {
    const h = setup({
      includes: [NEW.uid],
      descriptors: [...FLOOR, NEW, { uid: "soft-uid", folder: NEW.folder }],
      remote: { "exoas-new": R_X },
    });
    await write(h.fs, `${NEW.folder}/mine.md`, "USER EDIT");

    expect(await h.run()).toBeNull();

    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "mine.md": "USER EDIT" });
    expect([...h.fs.dirs].some((d) => d.startsWith(".exocortex/parked/"))).toBe(false);
  });

  it("RC27 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 «Unmount AssetSpace» runs under the switch lock: refused while a switch holds it (review r1 LOW-5)", async () => {
    const h = setup({ includes: [] });
    const lock = (h.mgr as unknown as { lockMgr: { acquireLock(p: string): Promise<boolean>; releaseLock(): Promise<void> } }).lockMgr;
    await write(h.fs, ".exocortex/.keep", "");
    expect(await lock.acquireLock("a switch")).toBe(true);
    await expect(h.mgr.withSwitchLock("unmount", async () => "ran")).rejects.toThrow(/a profile switch is running/);
    await lock.releaseLock();
    expect(await h.mgr.withSwitchLock("unmount", async () => "ran")).toBe("ran");
  });

  it("RC17 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a folder that a descriptor of the target set needs is not removed for its twin (review r3 L1, N10)", async () => {
    const h = setup({ includes: [NEW.uid], descriptors: [...FLOOR, NEW, DUP], remote: { "exoas-new": R_X } });
    await write(h.fs, `${NEW.folder}/mine.md`, "USER EDIT");

    expect(await h.run()).toBeNull();

    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "mine.md": "USER EDIT" });
    expect(h.journal().some((e) => e.phase === "phase2-destroyed")).toBe(false);
  });

  it("RC18 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder with no watermark takes its base from the tree of its mount base (review r1 MEDIUM-2, Q12)", async () => {
    const tree = [{ path: "x.md", blobSha: await blobOf("remote\n") }];
    const h = setup({ includes: [], removal: { watermarks: {}, mountBases: { "exoas-a": "abc1234" }, trees: { abc1234: tree } } });
    await seed(h as never, A.folder, { "x.md": "remote\n" });

    expect(await h.run()).toBeNull();

    expect(h.treeRequests).toEqual(["kitelev/exoas-a@abc1234"]);
    expect(gone(h.fs, A.folder)).toBe(true);
  });

  it("RC18b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 an edit against the mount base's tree refuses; an unreadable tree refuses naming the sync and the token", async () => {
    const tree = [{ path: "x.md", blobSha: await blobOf("remote\n") }];
    const h = setup({ includes: [], removal: { watermarks: {}, mountBases: { "exoas-a": "abc1234" }, trees: { abc1234: tree } } });
    await seed(h as never, A.folder, { "x.md": "edited\n" });
    expect(await h.run()).toContain("remove-refused: kitelev/exoas-a holds 1 file(s) not on the remote: x.md (edited)");

    const h2 = setup({ includes: [], removal: { watermarks: {}, mountBases: { "exoas-a": "abc1234" }, trees: {} } });
    await seed(h2 as never, A.folder, { "x.md": "remote\n" });
    const err = await h2.run();
    expect(err).toContain("remove-refused: kitelev/exoas-a — no watermark, and the tree of its mount base abc1234 could not be read");
    expect(err).toContain('run "Exocortex: Sync" first, then repeat the switch, or set a GitHub token if the repository is private and repeat the switch');
    expect(filesUnder(h2.fs, A.folder)).toEqual({ "x.md": "remote\n" });
  });

  it("RC19 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a resume refused by the removal check closes the window even on a cold metadata cache (review r1 MEDIUM-1, Q5)", async () => {
    const { wm } = await mountedA();
    const h = setup({ includes: [], coldCache: true, removal: { watermarks: { "exoas-a": wm } } });
    await seed(h as never, A.folder, { "x.md": "edited by the user\n" });
    await write(h.fs, ".exocortex/switch-journal.jsonl", JSON.stringify({ phase: "apply-starting", targetUid: "target", ts: "t" }) + "\n");
    await (h.mgr as unknown as { localDataStore: { save(s: unknown): Promise<void> } }).localDataStore.save({
      activeProfileUid: "source",
      _switchInProgress: true,
    });

    const r = await h.mgr.recoverIncompleteSwitch();

    expect(r.resumed).toBe(false);
    expect(h.state().inProgress).toBe(false);
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]).toContain("The interrupted profile switch was not resumed: Apply refused — no asset space changed: remove-refused: kitelev/exoas-a");
    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "edited by the user\n" });
  });

  it("RC20 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a git checkout is never removed: its own refusal, no advice to move files (review r1 LOW-4, Q13)", async () => {
    const { wm, files } = await mountedA();
    const h = setup({ includes: [], removal: { watermarks: { "exoas-a": wm } } });
    await seed(h as never, A.folder, { ...files, ".git": "gitdir: ../../.git/modules/a\n" });

    const err = await h.run();

    expect(err).toContain("remove-refused: kitelev/exoas-a — assetspaces/kitelev/exoas-a is a git checkout (it has .git)");
    expect(err).not.toContain("move away");
    expect(filesUnder(h.fs, A.folder)).toEqual({ ...files, ".git": "gitdir: ../../.git/modules/a\n" });
  });

  it("RC21 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 the check of a large folder shows a count of the files read (review r1 LOW-3)", async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 260; i++) many[`n${i}.md`] = `note ${i}\n`;
    const wm = await watermarkOf(SHA, many);
    const h = setup({ includes: [], removal: { watermarks: { "exoas-a": wm } } });
    await seed(h as never, A.folder, many);

    expect(await h.run()).toBeNull();

    expect(h.progress.some((e) => e.op === "check" && e.fileProcessed === 250)).toBe(true);
  });

  it("RC22 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 open editors under a leaving folder are saved and closed before it moves; a failed save leaves every folder (review r1 MEDIUM-3)", async () => {
    const { wm, files } = await mountedA();
    const asked: Array<{ folders: string[]; aStillThere: boolean }> = [];
    const ok = setup({
      includes: [],
      removal: { watermarks: { "exoas-a": wm } },
      closeEditorsUnder: async (folders) => {
        asked.push({ folders, aStillThere: filesUnder(ok.fs, A.folder)["x.md"] !== undefined });
        return [];
      },
    });
    await seed(ok as never, A.folder, files);
    expect(await ok.run()).toBeNull();
    expect(asked).toEqual([{ folders: [A.folder], aStillThere: true }]);
    expect(gone(ok.fs, A.folder)).toBe(true);

    const failing = setup({
      includes: [],
      removal: { watermarks: { "exoas-a": wm } },
      closeEditorsUnder: async () => [`${A.folder}/x.md`],
    });
    await seed(failing as never, A.folder, files);
    const err = await failing.run();
    expect(err).toContain(`these open notes could not be saved before their folders were moved: "${A.folder}/x.md"`);
    expect(filesUnder(failing.fs, A.folder)).toEqual(files);
  });

  it("RC23 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a rename that moved the folder and still threw counts as the move (review r1 MEDIUM-8, Q4)", async () => {
    const { wm, files } = await mountedA();
    const h = setup({ includes: [], removal: { watermarks: { "exoas-a": wm } } });
    await seed(h as never, A.folder, files);
    let first = true;
    wrap(h.fs, "rename", async (real, ...args) => {
      await (real as unknown as (...a: unknown[]) => Promise<void>)(...args);
      if (first) {
        first = false;
        throw new Error("EIO after move (injected)");
      }
    });

    expect(await h.run()).toBeNull();

    expect(gone(h.fs, A.folder)).toBe(true);
    expect(removingEmpty(h)).toBe(true);
  });

  it("RC24 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a failed mark-checked names the pending copy and strips no stanza (review r1 MEDIUM-6/7, Q3)", async () => {
    const { wm, files } = await mountedA();
    const h = setup({ includes: [], removal: { watermarks: { "exoas-a": wm } } });
    await seed(h as never, A.folder, files);
    // The header names the path, as a mounted stanza does: the strip would match it (matrix of PR-2, R13).
    const stanza = `[submodule "${A.folder}"]\n\tpath = ${A.folder}\n\turl = https://github.com/kitelev/exoas-a\n`;
    await write(h.fs, ".gitmodules", stanza);
    wrap(h.fs, "rename", async (real, ...args) => {
      const [, to] = args as unknown as [string, string];
      if (/\.checked-\d+-\d+$/.test(to)) throw new Error("EBUSY (injected)");
      await (real as unknown as (...a: unknown[]) => Promise<void>)(...args);
    });

    const err = await h.run();

    expect(err).toMatch(/"assetspaces\/kitelev\/exoas-a" was moved to "\.exocortex\/removing\/kitelev\/exoas-a\.pending-\d+-\d+" but could not be marked checked/);
    expect(h.fs.files.get(".gitmodules")).toBe(stanza);
    // The copy carries the record of the watermark at the move: the next
    // sweep moves it back (the watermark is unchanged).
    h.notes.length = 0;
    await h.mgr.sweepRemovalLeftovers();
    expect(filesUnder(h.fs, A.folder)).toEqual(files);
    expect(h.notes.join("\n")).toContain("an interrupted removal was undone");
  });

  it("RC25 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a pending copy the sweep could not settle refuses the removal of its repository (review r1 MEDIUM-4, Q8)", async () => {
    const { wm } = await mountedA();
    const h = setup({ includes: [], removal: { watermarks: { "exoas-a": wm } } });
    await write(h.fs, `${REMOVING}/kitelev/exoas-a.pending-2147483647-2/mine.md`, "unsent\n");
    await seed(h as never, A.folder, { "x.md": "remote\n" });
    h.fs.failRenameInto.push(".exocortex/kept/");

    const err = await h.run();

    expect(err).toContain(
      `remove-refused: kitelev/exoas-a — an interrupted removal left ${REMOVING}/kitelev/exoas-a.pending-2147483647-2, which the sweep could not settle; move it back or delete it by hand`,
    );
    expect(err).not.toContain("push the edits");
    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "remote\n" });
    expect(filesUnder(h.fs, `${REMOVING}/kitelev/exoas-a.pending-2147483647-2`)).toEqual({ "mine.md": "unsent\n" });
  });


  it("RC28 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a download marks its folder while it writes and removes the mark once complete (review r2, decision 1)", async () => {
    const h = setup({ includes: [NEW.uid], remote: { "exoas-new": R_X } });
    let markedWhileWriting = false;
    wrap(h.fs, "writeBinary", async (real, ...args) => {
      markedWhileWriting ||= h.fs.files.has(".exocortex/plugin-mounts/kitelev/exoas-new.json");
      return (real as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
    });

    expect(await h.run()).toBeNull();

    expect(markedWhileWriting).toBe(true);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "x.md": "remote\n" });
    expect([...h.fs.dirs, ...h.fs.files.keys()].some((x) => x.startsWith(".exocortex/plugin-mounts"))).toBe(false);
  });

  it("RC29 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder whose download never finished is not a mounted asset space, even when the sweep cannot move it aside (review r2, decision 3)", async () => {
    const h = setup({ includes: [NEW.uid], remote: { "exoas-new": R_X } });
    await write(h.fs, `${NEW.folder}/x.md`, "half\n");
    await write(h.fs, ".exocortex/plugin-mounts/kitelev/exoas-new.json", '{"version":1,"runId":"dead"}');
    h.fs.failRenameInto.push(".exocortex/kept/");

    const err = await h.run();

    expect(err).toContain(`refusing to mount onto "${NEW.folder}"`);
    expect(h.notes.join("\n")).toContain(
      `a download of kitelev/exoas-new stopped before it finished, and its folder ${NEW.folder} could not be moved aside`,
    );
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "x.md": "half\n" });
    expect(h.fs.files.has(".exocortex/plugin-mounts/kitelev/exoas-new.json")).toBe(true);
  });
});
