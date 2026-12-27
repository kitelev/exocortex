/**
 * @jest-environment node
 *
 * Bug 48199d43 — the REST apply rollback removes only what this run downloaded.
 *
 * A failed switch rolls back by unmounting every folder it had mounted so far.
 * Folders the run never downloaded were deleted with them:
 *
 *  - RB1/RB2  a folder that came back from `.exocortex/parked/` (`source =
 *             "unpark"`) — its bytes may hold edits that are not on the remote;
 *             the rollback must move it back to parking, and leave it in place
 *             (named) when the move back fails.
 *  - RB3      an unpark refused because the mount path is occupied.
 *  - RB4/RB6/RB7  a network mount whose path became occupied after the plan —
 *             while the confirm card was open, or during the download itself.
 *
 * Review round 1 of PR #4774 added RB5..RB19 (probes P1, P2, P4–P8, P10, P11,
 * P13 of the review, and the three-folder rollbacks of its MEDIUM-6).
 *
 * Driven through the REAL `RestAssetSpaceMount` over an in-memory
 * `vault.adapter`: park, unpark, unmount and the tarball mount are the
 * production moves, writes and deletes, so the axes observe the folders a user
 * would find on disk. The client serves a real gzipped tarball per repository,
 * or fails, or hangs, as each axis needs.
 */
import {
  A,
  DUP,
  FLOOR,
  Harness,
  NEW,
  OCCUPANT,
  PARKED,
  PARKED_EDIT,
  REMOTE_A,
  R_X,
  SOFT,
  TWO_FILES,
  failJournal,
  failSecondWrite,
  filesUnder,
  gone,
  hold,
  journalOf,
  parkedIntact,
  setup,
  tick,
  wrap,
  write,
} from "./helpers/restApplyHarness";

describe("bug 48199d43 — the REST rollback removes only what this run downloaded", () => {
  it("RB1 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a folder unparked by the failed switch goes back to parking with its bytes", async () => {
    const h = setup({ includes: [SOFT.uid, NEW.uid], parked: true });
    h.fs.files.set(`${PARKED}/sub/deep.md`, "deep\n");
    h.fs.dirs.add(`${PARKED}/sub`);
    const before = filesUnder(h.fs, PARKED);

    const error = await h.run();

    expect(error).toMatch(/network mount failed/);
    expect(filesUnder(h.fs, PARKED)).toEqual(before);
    expect(gone(h.fs, SOFT.folder)).toBe(true);
    expect(h.journal().some((e) => e.phase === "rest-rollback-parked" && e.as === SOFT.uid && e.error === undefined)).toBe(true);
  });

  /** SOFT unparks, NEW's download fails, and the move back into parking fails. */
  async function runWithFailingMoveBack(): Promise<{ h: Harness; error: string | null }> {
    const h = setup({ includes: [SOFT.uid, NEW.uid], parked: true });
    wrap(h.fs, "rename", async (real, ...args) => {
      const [a, b] = args as unknown as [string, string];
      await (real as unknown as (a: string, b: string) => Promise<void>)(a, b);
      if (a.startsWith(".exocortex/parked/")) h.fs.failRenameIntoParking = true;
    });
    return { h, error: await h.run() };
  }

  it("RB2 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a folder the rollback cannot move back to parking stays in place with its bytes", async () => {
    const { h, error } = await runWithFailingMoveBack();

    expect(error).toMatch(/network mount failed/);
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "edited-while-parked.md": PARKED_EDIT });
    expect(h.journal().some((e) => e.phase === "rest-rollback-parked" && e.as === SOFT.uid && typeof e.error === "string")).toBe(true);
  });

  it("RB2b @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 the failure message names the folder left in place", async () => {
    const { h } = await runWithFailingMoveBack();

    expect(h.notes.join("\n")).toContain(`left in place: "${SOFT.folder}"`);
  });

  it("RB3 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an unpark refused because the mount path is occupied leaves the occupant alone", async () => {
    const h = setup({
      includes: [SOFT.uid],
      parked: true,
      duringConfirm: [{ path: `${SOFT.folder}/occupant.md`, content: OCCUPANT }],
    });

    const error = await h.run();

    expect(error).toMatch(/refusing to unpark onto existing mount/);
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "occupant.md": OCCUPANT });
    expect(filesUnder(h.fs, PARKED)).toEqual({ "edited-while-parked.md": PARKED_EDIT });
  });

  const occupiedNew = (): Harness =>
    setup({
      includes: [NEW.uid],
      remote: { "exoas-new": { files: { "x.md": "remote\n" } } },
      duringConfirm: [{ path: `${NEW.folder}/occupant.md`, content: OCCUPANT }],
    });

  it("RB4 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a network mount onto a path that became occupied after the plan writes nothing there and removes nothing", async () => {
    const h = occupiedNew();

    const error = await h.run();

    expect(error).toContain(`refusing to mount onto "${NEW.folder}"`);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "occupant.md": OCCUPANT });
    expect(h.fetches).toEqual([]);
  });

  it("RB4b @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 the failure message names the occupied path instead of blaming the connection", async () => {
    const h = occupiedNew();

    await h.run();

    const message = h.notes.join("\n");
    expect(message).toContain(`"${NEW.folder}" appeared on disk after the plan was made`);
    expect(message).not.toMatch(/Check your connection/);
  });

  it("RB5 control — a network mount that fails part-way through its writes is removed", async () => {
    const h = setup({ includes: [NEW.uid], remote: { "exoas-new": TWO_FILES } });
    const writes = failSecondWrite(h.fs);

    const error = await h.run();

    expect(error).toMatch(/disk full/);
    expect(writes.count()).toBe(2);
    expect(gone(h.fs, NEW.folder)).toBe(true);
  });

  it("RB6 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a folder written onto the mount path during a download that then fails is left alone (P1)", async () => {
    const h = setup({
      includes: [NEW.uid],
      remote: { "exoas-new": { fail: "fetch failed (injected)", during: (fs) => write(fs, `${NEW.folder}/mine.md`, OCCUPANT) } },
    });

    const error = await h.run();

    expect(error).toMatch(/fetch failed/);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "mine.md": OCCUPANT });
  });

  it("RB7 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a folder written onto the mount path during a download that succeeds is not written over (P2)", async () => {
    const h = setup({
      includes: [NEW.uid],
      remote: { "exoas-new": { files: { "note.md": "REMOTE\n" }, during: (fs) => write(fs, `${NEW.folder}/note.md`, OCCUPANT) } },
    });

    const error = await h.run();

    expect(error).toContain(`refusing to mount onto "${NEW.folder}"`);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "note.md": OCCUPANT });
  });

  it("RB8 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an unpark whose rename moved the folder and then threw is moved back to parking (P4)", async () => {
    const h = setup({ includes: [SOFT.uid], parked: true });
    let renames = 0;
    wrap(h.fs, "rename", async (real, ...args) => {
      const [a, b] = args as unknown as [string, string];
      await (real as unknown as (a: string, b: string) => Promise<void>)(a, b);
      if (++renames === 1) throw new Error("EIO after the move (injected)");
    });

    const error = await h.run();

    expect(error).toMatch(/EIO after the move/);
    expect(parkedIntact(h.fs)).toBe(true);
  });

  it("RB9 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a journal failure right after an unpark still moves the folder back to parking (P5)", async () => {
    const h = setup({ includes: [SOFT.uid, NEW.uid], parked: true });
    failJournal(h.fs, "phase2-unparked");

    const error = await h.run();

    expect(error).toMatch(/ENOSPC journal/);
    expect(parkedIntact(h.fs)).toBe(true);
  });

  it("RB10 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a journal failure inside the rollback neither stops it nor hides the original error (P6)", async () => {
    const h = setup({ includes: [A.uid, SOFT.uid, NEW.uid], parked: true, remote: { "exoas-a": REMOTE_A } });
    failJournal(h.fs, "rest-rollback-unmounted");

    const error = await h.run();

    expect(error).toMatch(/network mount failed/);
    expect(gone(h.fs, A.folder)).toBe(true);
    expect(parkedIntact(h.fs)).toBe(true);
  });

  it("RB11 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a failing existence check of a mount path still rolls back the unpark (P6b)", async () => {
    const h = setup({ includes: [SOFT.uid, NEW.uid], parked: true });
    let n = 0;
    wrap(h.fs, "exists", async (real, ...args) => {
      const [p] = args as unknown as [string];
      if (p === NEW.folder && ++n > 1) throw new Error("EIO stat (injected)");
      return (real as unknown as (p: string) => Promise<boolean>)(p);
    });

    const error = await h.run();

    expect(error).toMatch(/EIO stat/);
    expect(parkedIntact(h.fs)).toBe(true);
  });

  it("RB12 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a run abandoned by the watchdog that fails after a successful retry rolls nothing back (P7)", async () => {
    const h = setup({
      includes: [SOFT.uid, NEW.uid],
      parked: true,
      timeoutMs: 40,
      remote: { "exoas-new": { hangOnce: true, files: { "x.md": "remote\n" } } },
    });
    expect(await h.run()).toMatch(/timed out/);
    expect(await h.run()).toBeNull();
    await write(h.fs, `${NEW.folder}/after.md`, "an edit after the successful switch\n");

    h.releaseHang(new Error("late network failure (injected)"));
    await tick(50);

    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "x.md": "remote\n", "after.md": "an edit after the successful switch\n" });
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "edited-while-parked.md": PARKED_EDIT });
  });

  it("RB13 two descriptors naming one repository mount it once instead of refusing (P8)", async () => {
    const h = setup({
      includes: [NEW.uid, DUP.uid],
      descriptors: [...FLOOR, NEW, DUP],
      remote: { "exoas-new": { files: { "x.md": "remote\n" } } },
    });

    expect(await h.run()).toBeNull();
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "x.md": "remote\n" });
    // Review LOW-5: the second switch must not refuse its own folder.
    expect(await h.run()).toBeNull();
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "x.md": "remote\n" });
  });

  it("RB14 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a refused unpark names both copies, and the next switch warns that both exist (P10)", async () => {
    const h = setup({
      includes: [SOFT.uid],
      parked: true,
      duringConfirm: [{ path: `${SOFT.folder}/occupant.md`, content: OCCUPANT }],
    });

    await h.run();
    const first = h.notes.join("\n");
    h.notes.length = 0;
    await h.run();
    const retry = h.notes.join("\n");

    expect(first).toContain(`"${SOFT.folder}" is occupied`);
    expect(first).toContain(`"${PARKED}"`);
    expect(first).not.toMatch(/Check your connection/);
    expect(retry).toContain(`a parked copy also exists at "${PARKED}"`);
  });

  it("RB15 a partial download the rollback cannot delete is named, and its marker stays (P11)", async () => {
    // RFC daa1988f Ч2 (review r2 of PR-2) — the files go straight to the mount
    // path under the run's marker; a folder the rollback cannot delete keeps
    // the marker (no sync reads it) until the next sweep moves it aside.
    const h = setup({ includes: [NEW.uid], remote: { "exoas-new": TWO_FILES } });
    failSecondWrite(h.fs);
    h.fs.failRenameInto.push(".exocortex/removing/");

    await h.run();

    expect(h.notes.join("\n")).toContain(`could not be removed and hold part of a download: "${NEW.folder}"`);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "1.md": "one\n" });
    expect(h.fs.files.has(".exocortex/plugin-mounts/kitelev/exoas-new.json")).toBe(true);
  });

  it("RB15b a download whose marker cannot be written writes nothing and leaves no marker (review r2 B3)", async () => {
    const h = setup({ includes: [NEW.uid], remote: { "exoas-new": TWO_FILES } });
    wrap(h.fs, "write", async (real, ...args) => {
      const [path] = args as unknown as [string];
      if (path.startsWith(".exocortex/plugin-mounts/")) {
        await (real as unknown as (...a: unknown[]) => Promise<unknown>)(path, '{"version":1,"ru');
        throw new Error("ENOSPC (injected)");
      }
      return (real as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
    });

    expect(await h.run()).toMatch(/ENOSPC/);

    expect(gone(h.fs, NEW.folder)).toBe(true);
    expect([...h.fs.dirs, ...h.fs.files.keys()].some((x) => x.startsWith(".exocortex/plugin-mounts/kitelev/"))).toBe(false);
  });

  it("RB16 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a park refused by an existing parked copy names both copies (P13)", async () => {
    const h = setup({ includes: [], parked: true });
    await write(h.fs, `${SOFT.folder}/occupant.md`, OCCUPANT);

    await h.run();

    const message = h.notes.join("\n");
    expect(message).toContain(`a parked copy already exists at "${PARKED}"`);
    expect(message).toContain(`"${SOFT.folder}"`);
    expect(message).not.toMatch(/re-run Apply to reconcile/);
    expect(filesUnder(h.fs, PARKED)).toEqual({ "edited-while-parked.md": PARKED_EDIT });
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "occupant.md": OCCUPANT });
  });

  it("RB17 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a failed download rolls back every earlier arrival: the download removed, the unpark parked again", async () => {
    // SOFT arrives BEFORE A: a rollback that stopped after its first unpark
    // (review mutant X1) would leave A's download behind.
    const h = setup({
      includes: [A.uid, SOFT.uid, NEW.uid],
      parked: true,
      remote: { "exoas-a": REMOTE_A },
      descriptors: [...FLOOR, SOFT, A, NEW],
    });

    const error = await h.run();

    expect(error).toMatch(/network mount failed/);
    expect(gone(h.fs, A.folder)).toBe(true);
    expect(parkedIntact(h.fs)).toBe(true);
    expect(gone(h.fs, NEW.folder)).toBe(true);
  });

  it("RB18 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an occupied mount path rolls back every earlier arrival and leaves the occupant", async () => {
    const h = setup({
      includes: [A.uid, SOFT.uid, NEW.uid],
      parked: true,
      remote: { "exoas-a": REMOTE_A, "exoas-new": { files: { "x.md": "remote\n" } } },
      duringConfirm: [{ path: `${NEW.folder}/occupant.md`, content: OCCUPANT }],
    });

    await h.run();

    expect(gone(h.fs, A.folder)).toBe(true);
    expect(parkedIntact(h.fs)).toBe(true);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "occupant.md": OCCUPANT });
  });

  it("RB21 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose removal returns late writes no journal entry for its old profile (N1)", async () => {
    const h = setup({ includes: [], profiles: { one: [], two: [A.uid] }, timeoutMs: 40, remote: { "exoas-a": R_X } });
    await write(h.fs, `${A.folder}/x.md`, "remote\n");
    // Review r1 LOW-1 of PR-2 (probe Q15) — the last step of the removal
    // (the delete of the checked copy) returns late.
    const release = hold(h.fs, "rmdir", (p) => /\.checked-\d+-\d+$/.test(p));
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();

    release();
    await tick(50);

    expect(h.journal().some((e) => e.phase === "phase2-destroyed" && e.targetUid === "one")).toBe(false);
    expect(h.state().active).toBe("two");
    expect(h.state().inProgress).toBe(false);
    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "remote\n" });
  });

  it("RB21b @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose move returns late puts the folder back (review r1 MEDIUM-9, Q14)", async () => {
    const h = setup({ includes: [], profiles: { one: [], two: [A.uid] }, timeoutMs: 40, remote: { "exoas-a": R_X } });
    await write(h.fs, `${A.folder}/x.md`, "remote\n");
    const release = hold(h.fs, "rename", (p) => p === A.folder);
    expect(await h.run("one")).toMatch(/timed out/);
    // ("two" finds A mounted: the move has not happened yet.)
    expect(await h.run("two")).toBeNull();

    release();
    await tick(50);

    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "remote\n" });
    expect([...h.fs.dirs].some((d) => d.startsWith(".exocortex/removing/kitelev/"))).toBe(false);
    expect(h.journal().some((e) => e.phase === "phase2-destroyed" && e.targetUid === "one")).toBe(false);
  });

  it("RB22 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose first journal write returns late leaves the in-progress flag down (N2)", async () => {
    const h = setup({ includes: [NEW.uid], timeoutMs: 40, remote: { "exoas-new": R_X } });
    const release = hold(h.fs, "write", journalOf("apply-starting"));
    expect(await h.run()).toMatch(/timed out/);
    expect(await h.run()).toBeNull();

    release();
    await tick(50);

    expect(h.state().inProgress).toBe(false);
  });

  it("RB23 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose download returns late writes nothing (N3)", async () => {
    let releaseDownload: () => void = () => undefined;
    let first = true;
    const h = setup({
      includes: [],
      profiles: { one: [NEW.uid], two: [] },
      timeoutMs: 40,
      remote: {
        "exoas-new": {
          files: { "x.md": "remote\n", "y.md": "remote\n" },
          during: async () => {
            if (first) {
              first = false;
              await new Promise<void>((r) => {
                releaseDownload = r;
              });
            }
          },
        },
      },
    });
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();

    releaseDownload();
    await tick(80);

    expect(gone(h.fs, NEW.folder)).toBe(true);
  });

  it("RB24 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose park journal returns late does not park the folder the newer profile keeps (N4)", async () => {
    const h = setup({ includes: [], profiles: { one: [], two: [SOFT.uid] }, timeoutMs: 40 });
    await write(h.fs, `${SOFT.folder}/e.md`, "mine\n");
    const release = hold(h.fs, "write", journalOf("phase2-parked"));
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();

    release();
    await tick(50);

    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "e.md": "mine\n" });
    expect(gone(h.fs, PARKED)).toBe(true);
  });

  it("RB25 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 the half download of an abandoned run is moved aside whole by the next switch, which downloads it again (N5, review r2)", async () => {
    const h = setup({ includes: [NEW.uid], timeoutMs: 40, remote: { "exoas-new": TWO_FILES } });
    const release = hold(h.fs, "writeBinary", (p) => p.endsWith("2.md"));
    expect(await h.run()).toMatch(/timed out/);
    // The half download is on its mount path, under the abandoned run's marker.
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "1.md": "one\n" });
    expect(h.fs.files.has(".exocortex/plugin-mounts/kitelev/exoas-new.json")).toBe(true);

    expect(await h.run()).toBeNull();
    expect(h.notes.join("\n")).toContain(
      "a download of kitelev/exoas-new stopped before it finished; its folder was moved to .exocortex/kept/kitelev/exoas-new-",
    );
    expect(h.notes.join("\n")).toContain("and a switch to a profile that includes it downloads it again");

    release(new Error("EIO (injected)"));
    await tick(50);

    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "1.md": "one\n", "2.md": "two\n" });
    expect([...h.fs.files.keys()].some((x) => x.startsWith(".exocortex/plugin-mounts/"))).toBe(false);
  });

  it("RB26 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose arrival journal returns late does not unpark what the newer profile leaves parked (N6)", async () => {
    const h = setup({
      includes: [],
      profiles: { one: [A.uid, SOFT.uid], two: [A.uid] },
      parked: true,
      timeoutMs: 40,
      remote: { "exoas-a": R_X },
    });
    const release = hold(h.fs, "write", journalOf("phase2-materialized"));
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();

    release();
    await tick(50);

    expect(parkedIntact(h.fs)).toBe(true);
  });

  it("RB27 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a broken archive does not take the folder written onto its path during the download", async () => {
    const h = setup({
      includes: [NEW.uid],
      remote: { "exoas-new": { raw: "not a tarball", during: (fs) => write(fs, `${NEW.folder}/mine.md`, OCCUPANT) } },
    });

    expect(await h.run()).not.toBeNull();
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "mine.md": OCCUPANT });
  });

  it("RB28 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a move back that moved the folder and then threw is not reported as left in place", async () => {
    const h = setup({ includes: [SOFT.uid, NEW.uid], parked: true });
    wrap(h.fs, "rename", async (real, ...args) => {
      const [a, b] = args as unknown as [string, string];
      await (real as unknown as (a: string, b: string) => Promise<void>)(a, b);
      if (b.startsWith(".exocortex/parked/")) throw new Error("EIO after the move (injected)");
    });

    await h.run();

    expect(parkedIntact(h.fs)).toBe(true);
    expect(h.notes.join("\n")).not.toMatch(/left in place/);
  });

  it("RB29 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an abandoned run whose occupied-path check returns late does not start the download", async () => {
    const h = setup({ includes: [], profiles: { one: [NEW.uid], two: [] }, timeoutMs: 40, remote: { "exoas-new": R_X } });
    let n = 0;
    const release = hold(h.fs, "exists", (p) => p === NEW.folder && ++n === 2);
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();

    release();
    await tick(60);

    expect(h.fetches).toEqual([]);
  });

  it("RB30 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a download of an abandoned run that completes late is not reported as partial (N8)", async () => {
    const h = setup({ includes: [NEW.uid], timeoutMs: 40, remote: { "exoas-new": TWO_FILES } });
    const release = hold(h.fs, "writeBinary", (p) => p.endsWith("2.md"));
    expect(await h.run()).toMatch(/timed out/);
    await h.run();
    await write(h.fs, `${NEW.folder}/mine.md`, OCCUPANT);
    h.notes.length = 0;

    release();
    await tick(50);

    expect(h.notes.join("\n")).not.toMatch(/download from an apply that timed out/);
    expect(filesUnder(h.fs, NEW.folder)).toEqual({ "1.md": "one\n", "2.md": "two\n", "mine.md": OCCUPANT });
  });

  it("RB31 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a run abandoned while it waited for its lock does not apply its old plan over the newer switch (N9)", async () => {
    const h = setup({
      includes: [],
      profiles: { one: [], two: [A.uid, NEW.uid] },
      timeoutMs: 40,
      remote: { "exoas-a": R_X, "exoas-new": R_X },
    });
    await write(h.fs, `${A.folder}/x.md`, "remote\n");
    const release = hold(h.fs, "write", (p) => /lock/.test(p));
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();
    await write(h.fs, `${A.folder}/mine.md`, OCCUPANT);

    release();
    await tick(80);

    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "remote\n", "mine.md": OCCUPANT });
    expect(h.state()).toEqual({ active: "two", inProgress: false });
  });

  it("RB32 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a run abandoned while it waited for the .exocortex folder does not apply its old plan over the newer switch (N9)", async () => {
    const h = setup({
      includes: [],
      profiles: { one: [], two: [A.uid, NEW.uid] },
      timeoutMs: 40,
      remote: { "exoas-a": R_X, "exoas-new": R_X },
    });
    await write(h.fs, `${A.folder}/x.md`, "remote\n");
    const release = hold(h.fs, "exists", (p) => p === ".exocortex");
    expect(await h.run("one")).toMatch(/timed out/);
    expect(await h.run("two")).toBeNull();
    await write(h.fs, `${A.folder}/mine.md`, OCCUPANT);

    release();
    await tick(80);

    expect(filesUnder(h.fs, A.folder)).toEqual({ "x.md": "remote\n", "mine.md": OCCUPANT });
    expect(h.state()).toEqual({ active: "two", inProgress: false });
  });

  it("RB20 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 an unpark refused because the parked copy is gone leaves the folder on the mount path alone", async () => {
    // The parked copy vanished and someone else's folder took the mount path
    // while the confirm card was open: nothing was moved, so nothing is ours.
    const h = setup({
      includes: [SOFT.uid],
      parked: true,
      duringConfirmDo: async (fs) => {
        await (fs.adapter.rmdir as unknown as (p: string, r: boolean) => Promise<void>)(PARKED, true);
        await write(fs, `${SOFT.folder}/occupant.md`, OCCUPANT);
      },
    });

    const error = await h.run();

    expect(error).toMatch(/nothing parked/);
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "occupant.md": OCCUPANT });
    expect(gone(h.fs, PARKED)).toBe(true);
  });

  it("RB19 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 a refused unpark rolls back every earlier arrival and leaves both copies", async () => {
    const h = setup({
      includes: [A.uid, SOFT.uid],
      parked: true,
      remote: { "exoas-a": REMOTE_A },
      duringConfirm: [{ path: `${SOFT.folder}/occupant.md`, content: OCCUPANT }],
    });

    await h.run();

    expect(gone(h.fs, A.folder)).toBe(true);
    expect(filesUnder(h.fs, SOFT.folder)).toEqual({ "occupant.md": OCCUPANT });
    expect(filesUnder(h.fs, PARKED)).toEqual({ "edited-while-parked.md": PARKED_EDIT });
  });

  it("RB33 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 the file whose write failed is the download's own: the folder is removed, not kept aside (review r2, decision 3)", async () => {
    const h = setup({ includes: [NEW.uid], remote: { "exoas-new": TWO_FILES } });
    let writes = 0;
    wrap(h.fs, "writeBinary", async (real, ...args) => {
      if (++writes === 2) {
        const [p] = args as unknown as [string];
        await (real as unknown as (...a: unknown[]) => Promise<unknown>)(p, new TextEncoder().encode("tw").buffer);
        throw new Error("EIO: disk full half way (injected)");
      }
      return (real as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
    });

    expect(await h.run()).toMatch(/disk full half way/);

    expect(gone(h.fs, NEW.folder)).toBe(true);
    expect([...h.fs.files.keys()].some((x) => x.startsWith(".exocortex/kept/"))).toBe(false);
    expect([...h.fs.files.keys()].some((x) => x.startsWith(".exocortex/plugin-mounts/"))).toBe(false);
  });

  it("RB34 @req:d4ccc901-83a4-4495-a4bb-43d1305dfd00 with the removal check wired, the half-written file of a failed write is the download's own too: the folder is removed, not kept aside (matrix of PR-2, N3)", async () => {
    const h = setup({ includes: [NEW.uid], remote: { "exoas-new": TWO_FILES }, removal: { watermarks: {} } });
    let writes = 0;
    wrap(h.fs, "writeBinary", async (real, ...args) => {
      if (++writes === 2) {
        const [p] = args as unknown as [string];
        await (real as unknown as (...a: unknown[]) => Promise<unknown>)(p, new TextEncoder().encode("tw").buffer);
        throw new Error("EIO: disk full half way (injected)");
      }
      return (real as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
    });

    expect(await h.run()).toMatch(/disk full half way/);

    expect(gone(h.fs, NEW.folder)).toBe(true);
    expect([...h.fs.files.keys()].some((x) => x.startsWith(".exocortex/kept/"))).toBe(false);
    expect([...h.fs.files.keys()].some((x) => x.startsWith(".exocortex/plugin-mounts/"))).toBe(false);
  });
});
