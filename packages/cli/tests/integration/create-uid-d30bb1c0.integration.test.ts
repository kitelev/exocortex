/**
 * req d30bb1c0 — `cli create --uid <uuid>` / `--uid-v5 <name>`: the caller
 * chooses the new asset's uid, and `create` is idempotent on it (an asset that
 * already carries the uid is reported with `existed: true` and nothing is
 * written).
 *
 * Drives the REAL `createCommand().parseAsync` against a temp vault (commander
 * → flag resolution → existence lookup through the planning fs adapter → core
 * `GenericAssetCreationService` → on-disk file), mirroring
 * `create-aliases-list-bb855bb2.integration.test.ts`.
 *
 * Axes (one per scenario of the requirement, plus U12 for the ordering the
 * requirement's Context states): U1 exact uid · U2 lower-casing · U3/U3b UUIDv5
 * reference value and namespace · U4 repeated call · U5 lookup by declared uid ·
 * U6/U6b dry-run · U7 --validate · U8–U8e/U9–U9d/U10 refusals · U11 unchanged default
 * output · U12 the existence check runs before planning · U13–U18 which file is
 * the existing asset (exact name, then declared uid; label null when absent) ·
 * U19 trimmed --uid · U20/U20b concurrent calls (exclusive write; the loser reports) ·
 * U21 the cross-process race (pre-check refusal) · U22 other write failures stay errors ·
 * U21b the adapter's write-time refusal reported · U23/U23b the exclusive write's own
 * refusal and its code (deterministic, via a dangling link). U20/U20b race two real
 * calls through a barrier at the adapter, so the loser always meets the exclusive
 * write's refusal (without the barrier the branch depended on the scheduler) ·
 * U24 a dangling <uid>.md link counts as present.
 *
 * Revert-verify: mutants in create-uid-d30bb1c0.spec.json (create.ts) and
 * create-uid-d30bb1c0.core.spec.json (the namespace constant in core).
 */
import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { v5 as uuidv5 } from "uuid";

const { createCommand } = await import("../../src/commands/create.js");
const { ExitCodes } = await import("../../src/utils/ExitCodes.js");
const { FileSystemVaultAdapter } = await import(
  "../../src/adapters/FileSystemVaultAdapter.js"
);
const { NodeFsAdapter } = await import("../../src/adapters/NodeFsAdapter.js");
const { EXOCORTEX_NAME_UID_NAMESPACE, nameBasedUid, GenericAssetCreationService } =
  await import("@kitelev/exocortex-core");

// The REAL methods, captured once at import time (feature-sdd §A155): a helper
// that read `prototype.<m>` at call time would pick up a spy left over by a
// failed test and call it recursively (review round 3: heap OOM, no axis named).
const REAL_ADAPTER_CREATE = FileSystemVaultAdapter.prototype.create;
const REAL_CREATE_ASSET = GenericAssetCreationService.prototype.createAsset;
const REAL_GET_MARKDOWN_FILES = NodeFsAdapter.prototype.getMarkdownFiles;

const CLASS_UID = "65b58c34-7451-4b89-bea3-483f7c65fe73"; // pass-through (ztlk:Note)
const REQ = "@req:d30bb1c0-6f5b-4a5e-aac8-037996a7c0d8";
const U = "1a2b3c4d-0000-4000-8000-00000000abcd";
/** RFC 4122 URL namespace. */
const URL_NAMESPACE = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";

describe("req d30bb1c0: cli create takes a caller-chosen uid and is idempotent on it", () => {
  let vault: string;
  let exitSpy: jest.SpiedFunction<typeof process.exit>;
  let stdoutSpy: jest.SpiedFunction<typeof process.stdout.write>;
  let stderrSpy: jest.SpiedFunction<typeof process.stderr.write>;
  let consoleErrSpy: jest.SpiedFunction<typeof console.error>;
  let stdoutChunks: string[];
  let stderrChunks: string[];
  let errChunks: string[];

  beforeEach(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), "cli-d30bb1c0-"));
    fs.mkdirSync(path.join(vault, "01 Inbox"), { recursive: true });
    stdoutChunks = [];
    stderrChunks = [];
    errChunks = [];
    consoleErrSpy = jest
      .spyOn(console, "error")
      .mockImplementation(((...a: unknown[]) => {
        errChunks.push(a.map(String).join(" "));
      }) as never);
    exitSpy = jest.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      throw new Error(`__process_exit_${code ?? 0}__`);
    }) as never);
    stdoutSpy = jest
      .spyOn(process.stdout, "write")
      .mockImplementation(((chunk: string | Uint8Array) => {
        stdoutChunks.push(String(chunk));
        return true;
      }) as never);
    stderrSpy = jest
      .spyOn(process.stderr, "write")
      .mockImplementation(((chunk: string | Uint8Array) => {
        stderrChunks.push(String(chunk));
        return true;
      }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    consoleErrSpy.mockRestore();
    // A helper's own `finally` does not run when its test times out; its spy
    // would then answer the NEXT test's calls (review round 4: a later plain
    // create reported `existed:true` or "disk full"). Restore every spy here.
    jest.restoreAllMocks();
    fs.rmSync(vault, { recursive: true, force: true });
  });

  /** Run the real `create`; never throws. Resets the captured output first. */
  const run = async (extraArgs: string[], label = "L"): Promise<void> => {
    stdoutChunks = [];
    stderrChunks = [];
    errChunks = [];
    exitSpy.mockClear();
    const argv = [
      "node",
      "exocortex",
      "--vault",
      vault,
      "--class",
      CLASS_UID,
      "--label",
      label,
      "--skip-wikilink-validation",
      ...extraArgs,
    ];
    try {
      await createCommand().parseAsync(argv);
    } catch (e) {
      const msg = String((e as Error)?.message);
      if (!/^__process_exit_\d+__$/.test(msg)) throw e;
    }
  };

  /** The single JSON document `create` printed on stdout. */
  const json = (): Record<string, unknown> => {
    const lines = stdoutChunks
      .join("")
      .split("\n")
      .filter((l) => l.trim().startsWith("{"));
    expect(lines).toHaveLength(1);
    return JSON.parse(lines[0]) as Record<string, unknown>;
  };

  /** Every markdown file in the vault, vault-relative, sorted. */
  const files = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".md")) out.push(path.relative(vault, full));
      }
    };
    walk(vault);
    return out.sort();
  };

  const uidLine = (rel: string): string | undefined =>
    fs
      .readFileSync(path.join(vault, rel), "utf-8")
      .split("\n")
      .find((l) => l.startsWith("exo__Asset_uid:"));

  const seed = (rel: string, uid: string, label: string): void => {
    fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
    fs.writeFileSync(
      path.join(vault, rel),
      `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: ${label}\n---\n`,
    );
  };

  it(`U1 ${REQ} --uid writes the asset with exactly that uid`, async () => {
    await run(["--uid", U]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(files()).toEqual([`01 Inbox/${U}.md`]);
    expect(uidLine(`01 Inbox/${U}.md`)).toBe(`exo__Asset_uid: ${U}`);
    expect(json()).toEqual({
      uuid: U,
      path: `01 Inbox/${U}.md`,
      label: "L",
      existed: false,
    });
  });

  it(`U2 ${REQ} an upper-case --uid is written in lower case`, async () => {
    await run(["--uid", U.toUpperCase()]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(files()).toEqual([`01 Inbox/${U}.md`]);
    expect(uidLine(`01 Inbox/${U}.md`)).toBe(`exo__Asset_uid: ${U}`);
  });

  it(`U3 ${REQ} --uid-v5 derives the documented reference value`, async () => {
    await run(["--uid-v5", "exocortex"]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(files()).toEqual([
      "01 Inbox/382f2e13-13d3-5850-99d4-680d29d0b68e.md",
    ]);
    expect(json().uuid).toBe("382f2e13-13d3-5850-99d4-680d29d0b68e");
  });

  it(`U3b ${REQ} the namespace is UUIDv5 of https://exocortex.my/ in the URL namespace`, () => {
    // What the requirement promises to callers that compute the uid themselves.
    expect(EXOCORTEX_NAME_UID_NAMESPACE).toBe(
      uuidv5("https://exocortex.my/", URL_NAMESPACE),
    );
    expect(nameBasedUid("session-a|start|2026-12-03T09:30:00.000Z")).toBe(
      "7eb99340-eb50-5650-b36b-4b0dd4644ccc",
    );
  });

  it(`U4 ${REQ} a repeated call writes nothing and reports the existing asset`, async () => {
    await run(["--uid-v5", "N"], "First label");
    expect(exitSpy).not.toHaveBeenCalled();
    const [written] = files();
    const before = fs.readFileSync(path.join(vault, written));

    await run(["--uid-v5", "N"], "Second label");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(files()).toEqual([written]);
    expect(fs.readFileSync(path.join(vault, written)).equals(before)).toBe(true);
    // The existing asset's path AND label, not the ones of the second request.
    expect(json()).toEqual({
      uuid: nameBasedUid("N"),
      path: written,
      label: "First label",
      existed: true,
    });
    expect(stderrChunks.join("")).toContain("nothing was written");
  });

  it(`U5 ${REQ} the existing asset is found by exo__Asset_uid when its file name differs`, async () => {
    seed("journal/2026-12-03.md", U, "Daily");
    await run(["--uid", U]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(files()).toEqual(["journal/2026-12-03.md"]);
    expect(json()).toEqual({
      uuid: U,
      path: "journal/2026-12-03.md",
      label: "Daily",
      existed: true,
    });
  });

  it(`U6 ${REQ} an existing uid under --dry-run prints no preview`, async () => {
    seed(`01 Inbox/${U}.md`, U, "Seeded");
    await run(["--uid", U, "--dry-run"]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(stderrChunks.join("")).not.toContain("DRY RUN PREVIEW");
    expect(json()).toMatchObject({ uuid: U, existed: true, label: "Seeded" });
    expect(files()).toEqual([`01 Inbox/${U}.md`]);
  });

  it(`U6b ${REQ} a new uid under --dry-run previews that uid and writes nothing`, async () => {
    await run(["--uid", U, "--dry-run"]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(stderrChunks.join("")).toContain(`exo__Asset_uid: ${U}`);
    expect(json()).toMatchObject({ uuid: U, existed: false });
    expect(files()).toEqual([]);
  });

  it(`U7 ${REQ} --validate writes the asset with the chosen uid`, async () => {
    await run(["--uid", U, "--validate"]);
    expect(errChunks.join(" || ")).toBe("");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(files()).toEqual([`01 Inbox/${U}.md`]);
    expect(uidLine(`01 Inbox/${U}.md`)).toBe(`exo__Asset_uid: ${U}`);
  });

  it(`U8 ${REQ} a malformed --uid is refused with exit 2 and nothing written`, async () => {
    await run(["--uid", "not-a-uuid"]);
    expect(exitSpy).toHaveBeenCalledWith(ExitCodes.INVALID_ARGUMENTS);
    expect(stderrChunks.join("")).toContain("is not a UUID");
    expect(files()).toEqual([]);
  });

  it(`U8b ${REQ} a --uid with characters after a UUID is refused`, async () => {
    // Locks the END anchor of the shape check.
    await run(["--uid", `${U}0`]);
    expect(exitSpy).toHaveBeenCalledWith(ExitCodes.INVALID_ARGUMENTS);
    expect(files()).toEqual([]);
  });

  it(`U8c ${REQ} a --uid with characters before a UUID is refused`, async () => {
    // Locks the START anchor of the shape check.
    await run(["--uid", `x${U}`]);
    expect(exitSpy).toHaveBeenCalledWith(ExitCodes.INVALID_ARGUMENTS);
    expect(files()).toEqual([]);
  });

  it(`U8d ${REQ} a --uid with non-hex characters in UUID shape is refused`, async () => {
    await run(["--uid", "gggggggg-0000-4000-8000-00000000abcd"]);
    expect(exitSpy).toHaveBeenCalledWith(ExitCodes.INVALID_ARGUMENTS);
    expect(files()).toEqual([]);
  });

  it(`U8e ${REQ} the nil and max UUIDs are refused`, async () => {
    for (const value of [
      "00000000-0000-0000-0000-000000000000",
      "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
    ]) {
      await run(["--uid", value]);
      expect(exitSpy).toHaveBeenCalledWith(ExitCodes.INVALID_ARGUMENTS);
      expect(stderrChunks.join("")).toContain("nil or max UUID");
      expect(files()).toEqual([]);
    }
  });

  it(`U9 ${REQ} an empty --uid-v5 name is refused with exit 2 and nothing written`, async () => {
    await run(["--uid-v5", ""]);
    expect(exitSpy).toHaveBeenCalledWith(ExitCodes.INVALID_ARGUMENTS);
    expect(stderrChunks.join("")).toContain("--uid-v5 needs a non-empty name");
    expect(files()).toEqual([]);
  });

  it(`U9b ${REQ} a --uid-v5 name of only whitespace is refused`, async () => {
    await run(["--uid-v5", "   "]);
    expect(exitSpy).toHaveBeenCalledWith(ExitCodes.INVALID_ARGUMENTS);
    expect(files()).toEqual([]);
  });

  it(`U9c ${REQ} a --uid-v5 name is hashed exactly as given, surrounding spaces included`, async () => {
    // The documented Python formula does not trim; a caller computing the uid
    // itself must land on the same asset.
    await run(["--uid-v5", " N "]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json().uuid).toBe(uuidv5(" N ", EXOCORTEX_NAME_UID_NAMESPACE));
    expect(json().uuid).not.toBe(nameBasedUid("N"));
  });

  it(`U9d ${REQ} a --uid-v5 name that is not valid text is refused, not thrown`, async () => {
    await run(["--uid-v5", "\uD800"]);
    expect(exitSpy).toHaveBeenCalledWith(ExitCodes.INVALID_ARGUMENTS);
    expect(stderrChunks.join("")).toContain("not valid text");
    expect(files()).toEqual([]);
  });

  it(`U10 ${REQ} --uid and --uid-v5 together are refused with exit 2 and nothing written`, async () => {
    await run(["--uid", U, "--uid-v5", "N"]);
    expect(exitSpy).toHaveBeenCalledWith(ExitCodes.INVALID_ARGUMENTS);
    expect(stderrChunks.join("")).toContain("mutually exclusive");
    expect(files()).toEqual([]);
  });

  it(`U11 ${REQ} without either flag the JSON keeps exactly uuid, path and label`, async () => {
    await run([]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(Object.keys(json()).sort()).toEqual(["label", "path", "uuid"]);
    expect(files()).toHaveLength(1);
  });

  it(`U12 ${REQ} the existence check runs before planning: a repeat that planning would refuse still reports the existing asset`, async () => {
    // Control: on its own, this flag combination is refused by planning
    // (a status on a class that carries none).
    await run(["--uid-v5", "other", "--status", "Done"]);
    expect(exitSpy).toHaveBeenCalled();
    expect(files()).toEqual([]);

    await run(["--uid-v5", "N"]);
    expect(exitSpy).not.toHaveBeenCalled();
    const [written] = files();

    await run(["--uid-v5", "N", "--status", "Done"]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(files()).toEqual([written]);
    expect(json()).toMatchObject({ uuid: nameBasedUid("N"), existed: true });
  });

  it(`U13 ${REQ} a file whose name only starts with the uid is not the existing asset`, async () => {
    seed(`archive/${U}-old.md`, "99999999-0000-4000-8000-000000000001", "Other asset");
    await run(["--uid", U]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json()).toMatchObject({ uuid: U, path: `01 Inbox/${U}.md`, existed: false });
    expect(files()).toEqual([`01 Inbox/${U}.md`, `archive/${U}-old.md`]);
  });

  it(`U13b ${REQ} a file whose name only ends with the uid is not the existing asset`, async () => {
    seed(`archive/old-${U}.md`, "99999999-0000-4000-8000-000000000003", "Other asset");
    await run(["--uid", U]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json()).toMatchObject({ uuid: U, path: `01 Inbox/${U}.md`, existed: false });
  });

  it(`U14 ${REQ} the exact <uid>.md is reported even when a prefixed file is listed first`, async () => {
    seed(`a/${U}-reflection.md`, "99999999-0000-4000-8000-000000000002", "Prefixed");
    seed(`b/${U}.md`, U, "Real");
    await run(["--uid", U]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json()).toEqual({ uuid: U, path: `b/${U}.md`, label: "Real", existed: true });
  });

  it(`U15 ${REQ} the file name is looked up before the declared uid`, async () => {
    // `journal/…` sorts before `zzz/…`: a declared-uid-first lookup would pick it.
    seed("journal/2026-12-03.md", U, "By declared uid");
    seed(`zzz/${U}.md`, U, "By name");
    await run(["--uid", U]);
    expect(json()).toMatchObject({ path: `zzz/${U}.md`, label: "By name", existed: true });
  });

  it(`U16 ${REQ} a <uid>.md with unreadable frontmatter is still the existing asset, its label null`, async () => {
    fs.writeFileSync(
      path.join(vault, "01 Inbox", `${U}.md`),
      "---\nexo__Asset_uid: [unclosed\n---\n",
    );
    await run(["--uid", U], "Requested label");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json()).toEqual({ uuid: U, path: `01 Inbox/${U}.md`, label: null, existed: true });
    expect(files()).toEqual([`01 Inbox/${U}.md`]);
  });

  it(`U17 ${REQ} an existing asset without a label is reported with label null, not the request's`, async () => {
    fs.writeFileSync(path.join(vault, "01 Inbox", `${U}.md`), `---\nexo__Asset_uid: ${U}\n---\n`);
    await run(["--uid", U], "Requested label");
    expect(json()).toEqual({ uuid: U, path: `01 Inbox/${U}.md`, label: null, existed: true });
  });

  it(`U18 ${REQ} an upper-case --uid finds an asset that declares the uid in lower case`, async () => {
    seed("journal/2026-12-03.md", U, "Daily");
    await run(["--uid", U.toUpperCase()]);
    expect(json()).toMatchObject({ path: "journal/2026-12-03.md", existed: true });
    expect(files()).toEqual(["journal/2026-12-03.md"]);
  });

  it(`U19 ${REQ} surrounding spaces of --uid are ignored`, async () => {
    await run(["--uid", ` ${U} `]);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(files()).toEqual([`01 Inbox/${U}.md`]);
  });

  /** Two `create --uid-v5 N` started together; returns their JSON documents. */
  const race = async (): Promise<Array<{ path: string; label: string; existed: boolean }>> => {
    stdoutChunks = [];
    stderrChunks = [];
    errChunks = [];
    exitSpy.mockClear();
    const argv = (label: string): string[] => [
      "node",
      "exocortex",
      "--vault",
      vault,
      "--class",
      CLASS_UID,
      "--label",
      label,
      "--skip-wikilink-validation",
      "--uid-v5",
      "N",
    ];
    const swallowExit = (e: unknown): void => {
      if (!/^__process_exit_\d+__$/.test(String((e as Error)?.message))) throw e;
    };
    // Barrier at the adapter's create: both calls pass the existence check and
    // planning, then BOTH run the adapter's pre-check before either writes — so
    // the loser is refused by the exclusive write itself, deterministically
    // (without the barrier the branch it took depended on the scheduler). A
    // lone arrival is released by a timer SHORTER than jest's 5 s test timeout,
    // and what released the gate is asserted, so that case fails as a named axis.
    let arrived = 0;
    let releasedBy: "second arrival" | "timer" | null = null;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const timer = setTimeout(() => {
      releasedBy ??= "timer";
      release();
    }, 2_000);
    const spy = jest
      .spyOn(FileSystemVaultAdapter.prototype, "create")
      .mockImplementation(async function (
        this: InstanceType<typeof FileSystemVaultAdapter>,
        ...rest: Parameters<typeof REAL_ADAPTER_CREATE>
      ) {
        arrived += 1;
        if (arrived >= 2) {
          releasedBy ??= "second arrival";
          release();
        }
        await gate;
        return REAL_ADAPTER_CREATE.apply(this, rest);
      });
    try {
      await Promise.all([
        createCommand().parseAsync(argv("A")).catch(swallowExit),
        createCommand().parseAsync(argv("B")).catch(swallowExit),
      ]);
    } finally {
      clearTimeout(timer);
      spy.mockRestore();
    }
    expect(releasedBy).toBe("second arrival");
    expect(arrived).toBe(2);
    return stdoutChunks
      .join("")
      .split("\n")
      .filter((l) => l.trim().startsWith("{"))
      .map((l) => JSON.parse(l) as { path: string; label: string; existed: boolean });
  };

  it(`U20 ${REQ} two concurrent calls with the same uid never both write: nothing is overwritten`, async () => {
    const docs = await race();
    const writers = docs.filter((d) => !d.existed);
    expect(writers).toHaveLength(1);
    expect(files()).toEqual([writers[0].path]);
    expect(fs.readFileSync(path.join(vault, writers[0].path), "utf-8")).toContain(
      `exo__Asset_label: ${writers[0].label}`,
    );
  });

  it(`U20b ${REQ} two concurrent calls with the same uid both succeed: the second reports the asset the first wrote`, async () => {
    const docs = await race();
    expect(errChunks.join(" || ")).toBe("");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(docs.map((d) => d.existed).sort()).toEqual([false, true]);
    const writer = docs.find((d) => !d.existed)!;
    const reporter = docs.find((d) => d.existed)!;
    expect(reporter.path).toBe(writer.path);
    // The reporter names the label that is ON DISK — the writer's.
    expect(reporter.label).toBe(writer.label);
  });

  /**
   * Runs `create` with `createAsset` wrapped: `before` runs just before the
   * real write — the moment another process wins the race (U21) or the disk
   * fails (U22). The spy is restored in `finally` (feature-sdd §A155).
   */
  const runWithWrite = async (
    args: string[],
    before: () => void,
    replaceWith?: Error,
  ): Promise<void> => {
    const spy = jest
      .spyOn(GenericAssetCreationService.prototype, "createAsset")
      .mockImplementation(async function (
        this: InstanceType<typeof GenericAssetCreationService>,
        ...rest: Parameters<typeof REAL_CREATE_ASSET>
      ) {
        before();
        if (replaceWith) throw replaceWith;
        return REAL_CREATE_ASSET.apply(this, rest);
      });
    try {
      await run(args);
    } finally {
      spy.mockRestore();
    }
  };

  it(`U21 ${REQ} another process writes the file between our check and our write: it is reported, not an error`, async () => {
    // Across processes the loser's existence check runs seconds before its
    // write, so the winner's file is usually already there when the adapter's
    // pre-check runs — the refusal that must carry code EEXIST too.
    await runWithWrite(["--uid", U], () => {
      seed(`01 Inbox/${U}.md`, U, "WINNER");
    });
    expect(errChunks.join(" || ")).toBe("");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json()).toEqual({ uuid: U, path: `01 Inbox/${U}.md`, label: "WINNER", existed: true });
  });

  it(`U22 ${REQ} a write failure that is not "already exists" is an error, even when the uid exists elsewhere by then`, async () => {
    await runWithWrite(
      ["--uid", U],
      () => {
        seed(`elsewhere/${U}.md`, U, "Elsewhere");
      },
      new Error("disk full"),
    );
    expect(exitSpy).toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalledWith(0);
    expect(errChunks.join(" || ")).toContain("disk full");
    expect(stdoutChunks.join("")).not.toContain('"existed":true');
  });

  /** A dangling link at `01 Inbox/x.md`; returns what the adapter's create threw. */
  const createOverDanglingLink = async (): Promise<{ caught: unknown; outside: string }> => {
    // The deterministic way into the exclusive write's refusal: \`pathExists\`
    // follows the link and answers "absent", the \`wx\` write sees the link
    // itself. A plain write followed the link and created the file OUTSIDE the
    // place the caller named.
    const outside = path.join(vault, "nowhere", "target.md");
    fs.symlinkSync(outside, path.join(vault, "01 Inbox", "x.md"));
    let caught: unknown;
    try {
      await new FileSystemVaultAdapter(vault).create("01 Inbox/x.md", "content");
    } catch (error) {
      caught = error;
    }
    return { caught, outside };
  };

  it(`U23 ${REQ} the exclusive write refuses a target the pre-check cannot see (a dangling link) and writes nothing`, async () => {
    const { caught, outside } = await createOverDanglingLink();
    expect((caught as Error)?.message).toBe("File already exists: 01 Inbox/x.md");
    expect(fs.existsSync(outside)).toBe(false);
  });

  it(`U23b ${REQ} the exclusive write's refusal carries code EEXIST`, async () => {
    const { caught } = await createOverDanglingLink();
    expect((caught as NodeJS.ErrnoException)?.code).toBe("EEXIST");
  });

  it(`U21b ${REQ} the adapter refuses with code EEXIST at write time (bypassing its pre-check): the winner is reported`, async () => {
    const spy = jest
      .spyOn(FileSystemVaultAdapter.prototype, "create")
      .mockImplementation(async (filePath: string) => {
        seed(filePath, U, "WINNER2");
        const refusal = new Error(`File already exists: ${filePath}`);
        (refusal as NodeJS.ErrnoException).code = "EEXIST";
        throw refusal;
      });
    try {
      await run(["--uid", U]);
    } finally {
      spy.mockRestore();
    }
    expect(errChunks.join(" || ")).toBe("");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json()).toEqual({ uuid: U, path: `01 Inbox/${U}.md`, label: "WINNER2", existed: true });
  });

  it(`U24 ${REQ} a dangling <uid>.md link counts as the existing asset, with label null`, async () => {
    const link = path.join(vault, "01 Inbox", `${U}.md`);
    const outside = path.join(vault, "nowhere", "target.md");
    fs.symlinkSync(outside, link);
    await run(["--uid", U]);
    expect(errChunks.join(" || ")).toBe("");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json()).toEqual({ uuid: U, path: `01 Inbox/${U}.md`, label: null, existed: true });
    expect(fs.existsSync(outside)).toBe(false);
  });

  // U25–U27: the name lookup sees what the vault listing sees (review round 4,
  // Z1/Z2/Y9). Each file carries a label but no exo__Asset_uid, so only the
  // NAME lookup can find it — the declared-uid fallback would hide a defect.
  const seedNameOnly = (rel: string, label: string): void => {
    fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
    fs.writeFileSync(path.join(vault, rel), `---\nexo__Asset_label: ${label}\n---\n`);
  };

  it(`U25 ${REQ} a <uid>.md under node_modules is the existing asset`, async () => {
    seedNameOnly(`node_modules/pkg/${U}.md`, "IN_NODE_MODULES");
    await run(["--uid", U]);
    expect(errChunks.join(" || ")).toBe("");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json()).toEqual({
      uuid: U,
      path: `node_modules/pkg/${U}.md`,
      label: "IN_NODE_MODULES",
      existed: true,
    });
    expect(files()).toEqual([`node_modules/pkg/${U}.md`]);
  });

  it(`U26 ${REQ} a <uid>.md directly inside a symbolically linked folder is the existing asset`, async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "cli-d30bb1c0-out-"));
    try {
      fs.writeFileSync(
        path.join(outside, `${U}.md`),
        "---\nexo__Asset_label: LINKED\n---\n",
      );
      fs.symlinkSync(outside, path.join(vault, "linked"), "dir");
      await run(["--uid", U]);
      expect(errChunks.join(" || ")).toBe("");
      expect(exitSpy).not.toHaveBeenCalled();
      expect(json()).toEqual({ uuid: U, path: `linked/${U}.md`, label: "LINKED", existed: true });
      expect(fs.readdirSync(path.join(vault, "01 Inbox"))).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it(`U27 ${REQ} a <uid>.MD the listing returns is the existing asset (case-insensitive name compare)`, async () => {
    // The CLI listing returns <uid>.MD on macOS and Windows (case-insensitive
    // glob), not on Linux. The listing is pinned here so the axis runs on every
    // platform and judges only the name comparison.
    seedNameOnly(`notes/${U}.MD`, "UPPER_EXT");
    const extra = `notes/${U}.MD`;
    jest
      .spyOn(NodeFsAdapter.prototype, "getMarkdownFiles")
      .mockImplementation(async function (this: InstanceType<typeof NodeFsAdapter>, root?: string) {
        const listed = await REAL_GET_MARKDOWN_FILES.call(this, root);
        // Only the whole-vault listing gets the path; a sub-root listing is left as is.
        if (root !== undefined || listed.includes(extra)) return listed;
        return [...listed, extra].sort();
      });
    await run(["--uid", U]);
    expect(errChunks.join(" || ")).toBe("");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json()).toEqual({ uuid: U, path: extra, label: "UPPER_EXT", existed: true });
    expect(fs.readdirSync(path.join(vault, "01 Inbox"))).toEqual([]);
  });

  it(`U28 ${REQ} a <uid>.md inside a hidden folder is not the existing asset`, async () => {
    // A trashed copy must not swallow the caller's write (review round 5, S2).
    seedNameOnly(`.trash/${U}.md`, "TRASHED");
    await run(["--uid", U]);
    expect(errChunks.join(" || ")).toBe("");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json()).toEqual({ uuid: U, path: `01 Inbox/${U}.md`, label: "L", existed: false });
    expect(fs.readFileSync(path.join(vault, ".trash", `${U}.md`), "utf-8")).toBe(
      "---\nexo__Asset_label: TRASHED\n---\n",
    );
  });

  it(`U29 ${REQ} a file named with the uid in upper case is the existing asset`, async () => {
    // The whole name is compared without case, the uid part too (review round 5, S7).
    const upper = `notes/${U.toUpperCase()}.md`;
    seedNameOnly(upper, "UPPER_UID");
    await run(["--uid", U]);
    expect(errChunks.join(" || ")).toBe("");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(json()).toEqual({ uuid: U, path: upper, label: "UPPER_UID", existed: true });
    expect(fs.readdirSync(path.join(vault, "01 Inbox"))).toEqual([]);
  });
});
