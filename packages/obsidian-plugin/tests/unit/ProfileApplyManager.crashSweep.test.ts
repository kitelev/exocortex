/**
 * @jest-environment node
 *
 * RFC daa1988f Ч2 (review r2 of PR-2, decision 8) — a download of the REST
 * profile switch, stopped at ANY adapter call (a crash, or a run the watchdog
 * gave up on), never leaves a folder that a sync would take for a mounted
 * asset space: after the next load or switch the mount path holds the whole
 * asset space or nothing, or still carries the download marker (every sync
 * of the repository refuses it). An abandoned run never removes or rewrites
 * what a newer run put there.
 *
 * The adapter is as strict as Obsidian's: no parent folder is made on write,
 * a rename onto an existing path or from a missing one throws, removing a
 * missing file throws. (After the reviewer's probes K2/K3/K5, round 2.)
 */
import {
  setup,
  wrap,
  write,
  tick,
  filesUnder,
  failSecondWrite,
  watermarkOf,
  NEW,
  type MemFs,
} from "./helpers/restApplyHarness";

const FULL: Record<string, string> = {
  "ns1/1.md": "one\n",
  "ns1/2.md": "two\n",
  "ns2/3.md": "three\n",
  "ns2/4.md": "four\n",
};
const REMOTE = { "exoas-new": { files: FULL } };
const MARKER = ".exocortex/plugin-mounts/kitelev/exoas-new.json";
const OPS = ["exists", "read", "write", "writeBinary", "remove", "mkdir", "rmdir", "rename", "list", "readBinary"];
const removal = { watermarks: {} as never };

type Real = (...x: unknown[]) => Promise<unknown>;

function strict(fs: MemFs): void {
  const par = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  for (const f of [...fs.files.keys()]) {
    let d = par(f);
    while (d) {
      fs.dirs.add(d);
      d = par(d);
    }
  }
  for (const n of ["write", "writeBinary"]) {
    wrap(fs, n, async (real, ...a) => {
      const [p] = a as unknown as [string];
      if (!fs.dirs.has(par(p))) throw new Error(`ENOENT parent of ${p}`);
      return (real as unknown as Real)(...a);
    });
  }
  wrap(fs, "rename", async (real, ...a) => {
    const [f, t] = a as unknown as [string, string];
    if (fs.dirs.has(t) || fs.files.has(t)) throw new Error("Destination file already exists!");
    if (!fs.dirs.has(f) && !fs.files.has(f)) throw new Error(`ENOENT ${f}`);
    if (!fs.dirs.has(par(t))) throw new Error(`ENOENT parent of ${t}`);
    return (real as unknown as Real)(...a);
  });
  wrap(fs, "remove", async (real, ...a) => {
    const [p] = a as unknown as [string];
    if (!fs.files.has(p)) throw new Error(`ENOENT ${p}`);
    return (real as unknown as Real)(...a);
  });
  wrap(fs, "rmdir", async (real, ...a) => {
    const [p] = a as unknown as [string];
    if (!fs.dirs.has(p)) throw new Error(`ENOENT ${p}`);
    return (real as unknown as Real)(...a);
  });
}

/** What a sync would see on the mount path: "full", "absent", or the partial file list. */
function mountState(fs: MemFs, extra: readonly string[] = []): string {
  const f = filesUnder(fs, NEW.folder);
  const names = Object.keys(f).filter((k) => !extra.includes(k));
  if (names.length === 0) return fs.dirs.has(NEW.folder) ? "EMPTYDIR" : "absent";
  return Object.entries(FULL).every(([k, v]) => f[k] === v) && names.length === Object.keys(FULL).length
    ? "full"
    : `PARTIAL ${names.sort().join(",")}`;
}

/** The invariant: a folder on the mount path is whole, or a sync refuses it. */
function syncSafe(fs: MemFs, extra: readonly string[] = []): boolean {
  const s = mountState(fs, extra);
  return s === "full" || s === "absent" || fs.files.has(MARKER);
}

/**
 * The watchdog under the test's hand (review r4 of PR-2: KS2 raced a real 25 ms
 * timer and failed under load). A run gets `timeoutMs: WATCH`; its deadline is
 * WATCH × units, so the only timers with a multiple of WATCH are watchdogs.
 * They never fire on their own; `fire()` gives up every live one.
 */
const WATCH = 987_654;
function controlledWatchdog(): { fire: () => void; restore: () => void } {
  const realSet = global.setTimeout;
  const realClear = global.clearTimeout;
  const live = new Map<unknown, () => void>();
  global.setTimeout = ((cb: (...x: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    if (ms === undefined || ms <= 0 || ms % WATCH !== 0) return realSet(cb, ms, ...rest);
    const handle = realSet(() => undefined, 2 ** 30);
    (handle as unknown as { unref?: () => void }).unref?.();
    live.set(handle, () => cb(...rest));
    return handle;
  }) as typeof setTimeout;
  global.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
    live.delete(handle);
    realClear(handle);
  }) as typeof clearTimeout;
  return {
    fire: () => {
      const due = [...live.values()];
      live.clear();
      for (const f of due) f();
    },
    restore: () => {
      global.setTimeout = realSet;
      global.clearTimeout = realClear;
    },
  };
}

/** Hold the first call `op` whose first argument matches `pred`; `reached` resolves when it is held. */
function holdAt(fs: MemFs, op: string, pred: (p: string) => boolean): { reached: Promise<void>; release: () => void } {
  let used = false;
  let release: () => void = () => undefined;
  let reach: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  wrap(fs, op, async (real, ...a) => {
    if (!used && pred(String(a[0]))) {
      used = true;
      reach();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return (real as unknown as Real)(...a);
  });
  return { reached, release: () => release() };
}

describe("RFC daa1988f Ч2 — a stopped download never looks mounted (review r2 of PR-2)", () => {
  it("KS1 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a crash at every adapter call of a switch, then a restart: the mount path is whole or nothing, and the next switch mounts it whole", async () => {
    let calls = 0;
    const bad: string[] = [];
    for (let k = 1; k < 400; k++) {
      const h = setup({ includes: [NEW.uid], remote: REMOTE, removal });
      strict(h.fs);
      let n = 0;
      let dead = true;
      let hit = "";
      for (const o of OPS) {
        wrap(h.fs, o, async (real, ...a) => {
          if (dead && ++n >= k) {
            if (n === k) hit = `${o} ${String((a as unknown[])[0])}`;
            return new Promise(() => undefined);
          }
          return (real as unknown as Real)(...a);
        });
      }
      const r = await Promise.race([h.run(), tick(15).then(() => "crashed")]);
      if (r !== "crashed") {
        calls = k - 1;
        break;
      }
      dead = false;
      // A restart: a new manager over the same files.
      const h2 = setup({ includes: [NEW.uid], remote: REMOTE, removal });
      h2.fs.files.clear();
      h2.fs.dirs.clear();
      for (const [a, b] of h.fs.files) h2.fs.files.set(a, b);
      for (const d of h.fs.dirs) h2.fs.dirs.add(d);
      strict(h2.fs);
      await h2.mgr.sweepRemovalLeftovers();
      await h2.mgr.recoverIncompleteSwitch().catch(() => undefined);
      if (!syncSafe(h2.fs)) bad.push(`k=${k} at ${hit}: after the restart ${mountState(h2.fs)} with no marker`);
      // The next switch settles what is left and mounts the asset space whole
      // (the crashed run's lock is taken over once stale — 5 min, as on main).
      h2.fs.files.delete(".exocortex/switch-lock.json");
      const err = await h2.run();
      if (err !== null || mountState(h2.fs) !== "full" || h2.fs.files.has(MARKER)) {
        bad.push(`k=${k} at ${hit}: the next switch gave ${String(err).slice(0, 80)} ${mountState(h2.fs)} marker=${h2.fs.files.has(MARKER)}`);
      }
    }
    expect(calls).toBeGreaterThan(20);
    expect(bad).toEqual([]);
  }, 120000);

  it("KS2 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 an abandoned run held at every adapter call of its download wakes after a newer run: the newer folder and an edit in it stay", async () => {
    const watchdog = controlledWatchdog();
    try {
    let calls = 0;
    const bad: string[] = [];
    for (let k = 1; k < 200; k++) {
      const h = setup({ includes: [NEW.uid], remote: REMOTE, removal, timeoutMs: WATCH });
      strict(h.fs);
      let n = 0;
      let hit = "";
      let reached: () => void = () => undefined;
      const atHold = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let armed = true;
      let go: () => void = () => undefined;
      for (const o of OPS) {
        wrap(h.fs, o, async (real, ...a) => {
          const p = (a as unknown[]).map(String).slice(0, 2).join(" ");
          if (armed && h.state().inProgress && /plugin-mounts|exoas-new/.test(p) && ++n === k) {
            hit = `${o} ${p.slice(0, 110)}`;
            armed = false;
            reached();
            await new Promise<void>((resolve) => {
              go = resolve;
            });
          }
          return (real as unknown as Real)(...a);
        });
      }
      const first = h.run();
      await Promise.race([first, atHold]);
      if (hit === "") {
        calls = k - 1;
        break;
      }
      watchdog.fire();
      await first;
      const e2 = await Promise.race([h.run(), tick(400).then(() => "NEVER RETURNED")]);
      if (e2 !== null || mountState(h.fs) !== "full") {
        bad.push(`k=${k} at ${hit}: the newer run gave ${String(e2).slice(0, 80)} ${mountState(h.fs)}`);
        go();
        continue;
      }
      await write(h.fs, `${NEW.folder}/mine.md`, "mine\n");
      go();
      await tick(20);
      if (mountState(h.fs, ["mine.md"]) !== "full" || h.fs.files.get(`${NEW.folder}/mine.md`) !== "mine\n") {
        bad.push(`k=${k} at ${hit}: after the abandoned run woke ${mountState(h.fs, ["mine.md"])} mine=${h.fs.files.has(`${NEW.folder}/mine.md`)}`);
      }
      if (h.fs.files.has(MARKER)) bad.push(`k=${k} at ${hit}: a marker stayed after the newer run completed`);
    }
    expect(calls).toBeGreaterThan(10);
    expect(bad).toEqual([]);
    } finally {
      watchdog.restore();
    }
  }, 120000);

  it("KS3 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a marker cut by a failed write never locks the asset space: the next switch mounts it (review r2 B3)", async () => {
    const h = setup({ includes: [NEW.uid], remote: REMOTE, removal });
    strict(h.fs);
    let once = true;
    wrap(h.fs, "write", async (real, ...a) => {
      const [p] = a as unknown as [string];
      if (once && p === MARKER) {
        once = false;
        h.fs.files.set(p, '{"version": 1, "ru');
        throw new Error("ENOSPC (injected)");
      }
      return (real as unknown as Real)(...a);
    });

    expect(await h.run()).toMatch(/ENOSPC/);
    expect(syncSafe(h.fs)).toBe(true);
    expect(await h.run()).toBeNull();

    expect(mountState(h.fs)).toBe("full");
    expect(h.fs.files.has(MARKER)).toBe(false);
  });

  it("KS4 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 the rolled-back half of a failed download never goes back onto its mount path, even when its removal stops half way (review r3 C1)", async () => {
    const h = setup({
      includes: [NEW.uid],
      remote: REMOTE,
      removal: { watermarks: { "exoas-new": await watermarkOf("a".repeat(40), FULL) } },
    });
    failSecondWrite(h.fs);
    h.fs.failRenameInto.push(".exocortex/removing/kitelev/exoas-new.checked-");

    expect(await h.run()).toMatch(/disk full/);
    // The load sweep of the next start.
    await h.mgr.sweepRemovalLeftovers();

    expect(syncSafe(h.fs)).toBe(true);
    expect(mountState(h.fs)).toBe("absent");
    expect([...h.fs.dirs].some((d) => /^\.exocortex\/removing\/kitelev\/exoas-new\.pending-/.test(d))).toBe(false);
  });

  it("KS5 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a slow download outlives the watchdog and the user repeats the switch at once: no half folder is ever left for a sync (review r3 C2)", async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 60; i++) many[`ns${Math.floor(i / 6)}/${i}.md`] = `f${i}\n`;
    const state = (fs: MemFs): string => {
      const n = Object.keys(filesUnder(fs, NEW.folder)).length;
      return n === 60 ? "full" : n === 0 ? "absent" : `PARTIAL ${n}/60`;
    };
    const bad: string[] = [];
    let timedOut = 0;
    for (let t = 20; t < 140; t += 6) {
      const h = setup({
        includes: [NEW.uid],
        remote: { "exoas-new": { files: many } },
        removal: { watermarks: { "exoas-new": await watermarkOf("a".repeat(40), many) } },
        timeoutMs: t,
      });
      let slow = true;
      for (const o of OPS) {
        wrap(h.fs, o, async (real, ...a) => {
          if (slow) await tick(o === "writeBinary" ? 1 : 0);
          return (real as unknown as Real)(...a);
        });
      }
      const e1 = await h.run();
      if (e1 === null) break;
      timedOut++;
      const e2 = await h.run();
      await tick(160);
      slow = false;
      const st = state(h.fs);
      if (!(st === "full" || st === "absent" || h.fs.files.has(MARKER))) bad.push(`t=${t}: ${st} with no marker, the repeat gave ${String(e2).slice(0, 60)}`);
    }
    expect(timedOut).toBeGreaterThan(3);
    expect(bad).toEqual([]);
  }, 120000);


  it("KS6 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 abandoning the runs (the plugin unloads) stops a download before its next write and keeps its marker (review r3 C2)", async () => {
    const h = setup({ includes: [NEW.uid], remote: REMOTE, removal });
    let release: () => void = () => undefined;
    let held = false;
    wrap(h.fs, "writeBinary", async (real, ...a) => {
      if (!held) {
        held = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return (real as unknown as Real)(...a);
    });

    const run = h.run();
    await tick(20);
    h.mgr.abandonRuns();
    release();
    await run;
    await tick(20);

    expect(Object.keys(filesUnder(h.fs, NEW.folder)).length).toBeLessThan(Object.keys(FULL).length);
    expect(h.fs.files.has(MARKER)).toBe(true);
    expect(syncSafe(h.fs)).toBe(true);
  });

  it("KS7 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 an unloaded plugin instance changes nothing more: its switch and its sweep leave the disk as it was (review r4 R4-1)", async () => {
    const h = setup({ includes: [NEW.uid], remote: REMOTE, removal });
    // A download stopped half way: its folder and its marker are on disk.
    await write(h.fs, `${NEW.folder}/ns1/1.md`, "one\n");
    await write(h.fs, MARKER, JSON.stringify({ version: 1, runId: "1-1", target: NEW.folder, startedAt: "2026-12-25T00:00:00Z" }));
    strict(h.fs);
    const disk = (): string =>
      JSON.stringify([
        [...h.fs.files].filter(([k]) => k !== ".exocortex/switch-journal.jsonl").sort(),
        [...h.fs.dirs].sort(),
      ]);
    const before = disk();

    h.mgr.abandonRuns();
    const switched = await h.run();
    const noted = h.notes.length;
    const swept = await h.mgr.sweepRemovalLeftovers();

    expect(switched).not.toBeNull();
    expect(swept).toEqual([]);
    expect(h.notes.length).toBe(noted);
    expect(disk()).toBe(before);
  });

  it("KS8 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a download the watchdog gave up on keeps its marker only while its run may still write: the next switch drops it, and the asset space added afterwards syncs and survives a restart (review r4 R4-2)", async () => {
    const watchdog = controlledWatchdog();
    try {
      const h = setup({
        includes: [NEW.uid],
        profiles: { target: [NEW.uid], none: [] },
        remote: REMOTE,
        removal: { watermarks: { "exoas-new": await watermarkOf("a".repeat(40), FULL) } },
        timeoutMs: WATCH,
      });
      strict(h.fs);
      let writes = 0;
      let release: () => void = () => undefined;
      let reached: () => void = () => undefined;
      const atHold = new Promise<void>((resolve) => {
        reached = resolve;
      });
      wrap(h.fs, "writeBinary", async (real, ...a) => {
        if (++writes === 2) {
          reached();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return (real as unknown as Real)(...a);
      });

      const first = h.run();
      await atHold;
      watchdog.fire();
      expect(await first).toMatch(/timed out/);
      release();
      await tick(20);
      expect(h.fs.files.has(MARKER)).toBe(true);

      expect(await h.run("none")).toBeNull();
      expect(h.fs.files.has(MARKER)).toBe(false);

      // "Add AssetSpace" puts the whole package on the mount path; the user edits it.
      for (const [k, v] of Object.entries({ ...FULL, "mine.md": "mine\n" })) {
        const path = `${NEW.folder}/${k}`;
        for (let d = path.slice(0, path.lastIndexOf("/")); d.includes("/"); d = d.slice(0, d.lastIndexOf("/"))) h.fs.dirs.add(d);
        h.fs.files.set(path, v);
      }
      // The next start.
      await h.mgr.sweepRemovalLeftovers();

      expect(h.fs.files.has(MARKER)).toBe(false);
      expect(mountState(h.fs, ["mine.md"])).toBe("full");
      expect(h.fs.files.get(`${NEW.folder}/mine.md`)).toBe("mine\n");
    } finally {
      watchdog.restore();
    }
  });

  it("KS9 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 the rollback of an edited failed download that the watchdog gave up on never moves the newer run's folder aside (review r4 R4-3)", async () => {
    const watchdog = controlledWatchdog();
    try {
      const h = setup({
        includes: [NEW.uid],
        remote: REMOTE,
        removal: { watermarks: { "exoas-new": await watermarkOf("a".repeat(40), FULL) } },
        timeoutMs: WATCH,
      });
      strict(h.fs);
      let writes = 0;
      let failed = false;
      let held = false;
      let release: () => void = () => undefined;
      let reached: () => void = () => undefined;
      const atHold = new Promise<void>((resolve) => {
        reached = resolve;
      });
      wrap(h.fs, "writeBinary", async (real, ...a) => {
        if (!failed && ++writes === 3) {
          failed = true;
          await write(h.fs, `${NEW.folder}/mine.md`, "mine\n");
          throw new Error("ENOSPC (injected)");
        }
        return (real as unknown as Real)(...a);
      });
      for (const o of OPS) {
        wrap(h.fs, o, async (real, ...a) => {
          if (failed && !held && String(a[0]).startsWith(".exocortex/kept")) {
            held = true;
            reached();
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return (real as unknown as Real)(...a);
        });
      }

      const first = h.run();
      await atHold;
      // The held rollback named its kept copy already; a later name for the newer
      // run's copy keeps the two apart (same millisecond = a rename onto a taken
      // name, which would hide the defect by luck).
      await tick(3);
      watchdog.fire();
      expect(await first).toMatch(/timed out/);
      expect(await h.run()).toBeNull();
      expect(mountState(h.fs)).toBe("full");
      release();
      await tick(20);

      expect(mountState(h.fs)).toBe("full");
      expect([...h.fs.files].some(([k, v]) => k.startsWith(".exocortex/kept/") && k.endsWith("/mine.md") && v === "mine\n")).toBe(true);
    } finally {
      watchdog.restore();
    }
  });

  it("KS10 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a switch made while a run the watchdog gave up on still waits on a folder it makes keeps that run's marker: the folder made afterwards is never read by a sync, and the next start settles it (review r4 R4-2, matrix of PR-2)", async () => {
    const watchdog = controlledWatchdog();
    try {
      const h = setup({
        includes: [NEW.uid],
        profiles: { target: [NEW.uid], none: [] },
        remote: REMOTE,
        removal: { watermarks: { "exoas-new": await watermarkOf("a".repeat(40), FULL) } },
        timeoutMs: WATCH,
      });
      strict(h.fs);
      const held = holdAt(h.fs, "mkdir", (p) => p === `${NEW.folder}/ns2`);

      const first = h.run();
      await held.reached;
      watchdog.fire();
      expect(await first).toMatch(/timed out/);
      // The user switches on while the abandoned run still waits on its mkdir.
      expect(await h.run("none")).toBeNull();
      held.release();
      await tick(20);

      // The late mkdir made the folder again; the marker kept it from any sync.
      expect(mountState(h.fs)).toBe("EMPTYDIR");
      expect(h.fs.files.has(MARKER)).toBe(true);
      expect(syncSafe(h.fs)).toBe(true);
      await h.mgr.sweepRemovalLeftovers();
      expect(mountState(h.fs)).toBe("absent");
      expect(h.fs.files.has(MARKER)).toBe(false);
    } finally {
      watchdog.restore();
    }
  });

  it("KS11 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a run the watchdog gave up on, woken from the check of a folder it is about to make, makes no folder (matrix of PR-2)", async () => {
    const watchdog = controlledWatchdog();
    try {
      const h = setup({
        includes: [NEW.uid],
        profiles: { target: [NEW.uid], none: [] },
        remote: REMOTE,
        removal: { watermarks: { "exoas-new": await watermarkOf("a".repeat(40), FULL) } },
        timeoutMs: WATCH,
      });
      strict(h.fs);
      const held = holdAt(h.fs, "exists", (p) => p === `${NEW.folder}/ns2`);

      const first = h.run();
      await held.reached;
      watchdog.fire();
      expect(await first).toMatch(/timed out/);
      expect(await h.run("none")).toBeNull();
      expect(mountState(h.fs)).toBe("absent");
      held.release();
      await tick(20);

      expect(mountState(h.fs)).toBe("absent");
      expect(syncSafe(h.fs)).toBe(true);
    } finally {
      watchdog.restore();
    }
  });

  it("KS12 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a run the watchdog gave up on, woken from a folder it made, writes no file: an edit of a downloaded file in the newer run's folder stays (matrix of PR-2)", async () => {
    const watchdog = controlledWatchdog();
    try {
      const h = setup({ includes: [NEW.uid], remote: REMOTE, removal, timeoutMs: WATCH });
      strict(h.fs);
      const held = holdAt(h.fs, "mkdir", (p) => p === `${NEW.folder}/ns2`);

      const first = h.run();
      await held.reached;
      watchdog.fire();
      expect(await first).toMatch(/timed out/);
      expect(await h.run()).toBeNull();
      expect(mountState(h.fs)).toBe("full");
      h.fs.files.set(`${NEW.folder}/ns2/3.md`, "edited\n");
      held.release();
      await tick(20);

      expect(h.fs.files.get(`${NEW.folder}/ns2/3.md`)).toBe("edited\n");
      for (const k of ["ns1/1.md", "ns1/2.md", "ns2/4.md"]) expect(h.fs.files.get(`${NEW.folder}/${k}`)).toBe(FULL[k]);
    } finally {
      watchdog.restore();
    }
  });

  it("KS13 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 the rollback of a failed download that the watchdog gives up on while its move is in flight never puts the half back onto its mount path (matrix of PR-2)", async () => {
    const watchdog = controlledWatchdog();
    try {
      const h = setup({
        includes: [NEW.uid],
        remote: REMOTE,
        removal: { watermarks: { "exoas-new": await watermarkOf("a".repeat(40), FULL) } },
        timeoutMs: WATCH,
      });
      strict(h.fs);
      failSecondWrite(h.fs);
      let moved = 0;
      let release: () => void = () => undefined;
      let reach: () => void = () => undefined;
      const reached = new Promise<void>((resolve) => {
        reach = resolve;
      });
      wrap(h.fs, "rename", async (real, ...a) => {
        const [f, t] = a as unknown as [string, string];
        const r = await (real as unknown as Real)(...a);
        if (f === NEW.folder && t.startsWith(".exocortex/removing/") && ++moved === 1) {
          reach();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return r;
      });

      const first = h.run();
      await reached;
      watchdog.fire();
      expect(await first).toMatch(/timed out/);
      release();
      await tick(20);

      expect(mountState(h.fs)).toBe("absent");
      expect(syncSafe(h.fs)).toBe(true);
    } finally {
      watchdog.restore();
    }
  });

  it("KS14 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a run the watchdog gave up on whose marker write was in flight takes that marker back when the write lands (matrix of PR-2; the same write landing during a newer run's download is a known limit of PR-2)", async () => {
    const watchdog = controlledWatchdog();
    try {
      const h = setup({ includes: [NEW.uid], remote: REMOTE, removal, timeoutMs: WATCH });
      strict(h.fs);
      let landed = false;
      let release: () => void = () => undefined;
      let reach: () => void = () => undefined;
      const reached = new Promise<void>((resolve) => {
        reach = resolve;
      });
      wrap(h.fs, "write", async (real, ...a) => {
        const [p] = a as unknown as [string];
        if (p !== MARKER || landed) return (real as unknown as Real)(...a);
        reach();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        const r = await (real as unknown as Real)(...a);
        landed = h.fs.files.has(MARKER);
        return r;
      });

      const first = h.run();
      await reached;
      watchdog.fire();
      expect(await first).toMatch(/timed out/);
      expect(h.fs.dirs.has(".exocortex/plugin-mounts/kitelev")).toBe(true);
      release();
      await tick(20);

      expect(landed).toBe(true);
      expect(h.fs.files.has(MARKER)).toBe(false);
      expect(mountState(h.fs)).toBe("absent");
    } finally {
      watchdog.restore();
    }
  });
});
