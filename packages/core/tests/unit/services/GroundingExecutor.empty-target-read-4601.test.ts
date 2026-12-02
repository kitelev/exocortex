/**
 * Issue #4601 — `apply set-label` can wipe every frontmatter key it did not
 * target, leaving only `aliases` + `exo__Asset_updatedAt`.
 *
 * Mechanism (reproduced with the published CLI next to a second process that
 * rewrites the same asset in place): a writer that opens the file with
 * `O_TRUNC` and then writes leaves it EMPTY in between. A read-modify-write
 * step whose read lands in that gap gets "" for a file that is whole a moment
 * later. Every such step builds its output FROM what it read, so on ""
 * `updateProperty` opens a fresh frontmatter block holding only the step's own
 * key, and the write that follows replaces the asset with it.
 *
 * Fix under test (`GroundingExecutor.readTargetForMutation` + the rollback
 * guard): an empty read is taken again after a short wait, a target that STAYS
 * empty is refused instead of rebuilt, and a zero-length pre-composite snapshot
 * is never written back by the rollback.
 *
 * Production-shape: the REAL `GroundingExecutor` over an in-memory fs that
 * honours read-after-write. The other writer is modelled where it acts — on
 * the READ: a scripted read returns "" while the file itself stays whole
 * (the writer finishes right after), or the file really is empty.
 *
 * Axes (mutants in the sibling `.spec.json`):
 *   E1  the reported shape: an in-place rewrite triggered by the command's own
 *       second write empties the read of the append step — the asset survives
 *   E2  the same command with the gap on EVERY one of its read positions
 *   E3a…E3j  every read-modify-write branch, gap on every read position
 *   E4a…E4j  every read-modify-write branch refuses a target that stays empty
 *            (one letter per branch, so each call site has an axis pair of
 *            its own and a mutant of its own)
 *   E5  the rollback does not write a zero-length snapshot back
 *   E6  the re-read ladder: 10 → 40 → 150 ms, then the refusal
 *   E7  content that appears only on the LAST re-read is still used
 *   E8  control — an undisturbed command never waits and never re-reads
 *   E9  a target that loses its content mid-composite: refusal + the
 *       pre-composite bytes restored
 */

import {
  GroundingExecutor,
  ServiceRegistry,
  type WorkflowResolverPort,
} from "../../../src/services/GroundingExecutor";
import { GroundingType } from "../../../src/domain/constants/GroundingType";
import { AssetClass } from "../../../src/domain/constants/AssetClass";
import { EffortStatus } from "../../../src/domain/constants/EffortStatus";
import type { GroundingDefinition } from "../../../src/domain/models/CommandDefinition";
import type { WorkflowDefinition } from "../../../src/domain/models/WorkflowDefinition";
import { frozenClock } from "../../../src/services/IClock";

const CLOCK_ISO = "2026-11-05T10:20:30";
const TARGET_IRI = "obsidian://vault/settings/s-1.md";
const FILE_PATH = "/vault/settings/s-1.md";

const TASK_UID = "1b20a8f0-d745-4e93-91db-4531b3df120e";
const DOING_UID = "027e78f4-6e16-4b36-b8fb-5510507d5745";
const DONE_UID = "7b9b3116-7c3c-438c-9618-94fe301320a6";
const ASSET_UID = "22222222-2222-4222-8222-222222222222";

const EMPTY_READ_MESSAGE = "reads back empty (0 bytes)";

/**
 * A whole asset: the keys `set-label` targets (label, aliases, updatedAt) and
 * the ones it must never touch (uid, class, status, counters, a custom key,
 * the body).
 */
const SEED = [
  "---",
  `exo__Asset_uid: ${ASSET_UID}`,
  "exo__Asset_createdAt: 2026-11-01T10:00:00",
  "exo__Asset_updatedAt: 2026-11-01T10:00:00",
  "exo__Instance_class:",
  `  - "[[${TASK_UID}|ems__Task]]"`,
  'exo__Asset_label: "Mode = old"',
  "aliases:",
  '  - "Mode = old"',
  `ems__Effort_status: "[[${DOING_UID}]]"`,
  "ems__Effort_votes: 3",
  "ems__Effort_plannedStartTimestamp: 2026-06-01T09:00:00",
  "test__Setting_key: day",
  "---",
  "Body line that must survive.",
].join("\n");

/** What `set-label` has no business changing. */
const UNTOUCHED_LINES = [
  `exo__Asset_uid: ${ASSET_UID}`,
  "exo__Asset_createdAt: 2026-11-01T10:00:00",
  `  - "[[${TASK_UID}|ems__Task]]"`,
  `ems__Effort_status: "[[${DOING_UID}]]"`,
  "ems__Effort_votes: 3",
  "ems__Effort_plannedStartTimestamp: 2026-06-01T09:00:00",
  "test__Setting_key: day",
  "Body line that must survive.",
];

/**
 * In-memory fs honouring read-after-write, plus the two ways a target can read
 * back empty:
 *   - `gapOnRead(n)` — the n-th read of the target (1-based) lands in another
 *     writer's truncate→write gap: it returns "" although the file is whole;
 *   - `gapAfterWrite(n)` — the same gap, opened by OUR n-th write (a writer
 *     that reacts to the change and rewrites the file in place): the next read
 *     returns "";
 *   - `loseContentAfterWrite(n)` — after our n-th write the file really is
 *     empty and stays so.
 */
function makeFs(seed: string) {
  const files = new Map<string, string>([[FILE_PATH, seed]]);
  const gapReads = new Set<number>();
  let gapAfterWriteN: number | null = null;
  let loseAfterWriteN: number | null = null;
  let gapOpen = false;
  let targetReads = 0;
  let targetWrites = 0;

  const reader = {
    readFile: jest.fn(async (path: string) => {
      if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
      if (path === FILE_PATH) {
        targetReads += 1;
        if (gapOpen) {
          gapOpen = false;
          return "";
        }
        if (gapReads.has(targetReads)) return "";
      }
      return files.get(path) as string;
    }),
    fileExists: jest.fn(async (path: string) => files.has(path)),
    getMarkdownFiles: jest.fn().mockResolvedValue([]),
  };
  const write = async (path: string, content: string): Promise<void> => {
    files.set(path, content);
    if (path !== FILE_PATH) return;
    targetWrites += 1;
    if (gapAfterWriteN === targetWrites) gapOpen = true;
    if (loseAfterWriteN === targetWrites) files.set(path, "");
  };
  const writer = {
    createFile: jest.fn(async (path: string, content: string) => {
      await write(path, content);
      return "";
    }),
    updateFile: jest.fn(write),
    writeFile: jest.fn(write),
    deleteFile: jest.fn(async (path: string) => {
      files.delete(path);
    }),
    renameFile: jest.fn().mockResolvedValue(undefined),
  };
  return {
    files,
    reader,
    writer,
    gapOnRead: (n: number) => gapReads.add(n),
    gapAfterWrite: (n: number) => {
      gapAfterWriteN = n;
    },
    loseContentAfterWrite: (n: number) => {
      loseAfterWriteN = n;
    },
    targetReads: () => targetReads,
    /** Every content this command wrote to the target, in order. */
    targetWritesContent: (): string[] =>
      writer.updateFile.mock.calls
        .filter(([path]) => path === FILE_PATH)
        .map(([, content]) => content as string),
  };
}

type Fs = ReturnType<typeof makeFs>;

function gnd(overrides: Record<string, unknown>): GroundingDefinition {
  return {
    id: "gnd-4601",
    label: "empty target read axis",
    ...overrides,
  } as unknown as GroundingDefinition;
}

/** A Task workflow with a single forward Doing→Done transition. */
function doingToDoneResolver(): WorkflowResolverPort {
  const wf: WorkflowDefinition = {
    id: "wf-task",
    name: "Task Default Workflow",
    targetClass: AssetClass.TASK,
    states: [],
    transitions: [
      {
        from: EffortStatus.DOING,
        to: EffortStatus.DONE,
        label: "✓ Done",
        isRollback: false,
        postActions: [],
      },
    ],
    initialState: EffortStatus.DRAFT,
    terminalStates: [EffortStatus.DONE, EffortStatus.TRASHED],
    isDefault: true,
  };
  return { resolveForAssetOrNull: jest.fn().mockResolvedValue(wf) };
}

function makeExecutor(
  fs: Fs,
  sleep: jest.Mock = jest.fn(async () => undefined),
) {
  const exec = new GroundingExecutor(
    fs.reader,
    fs.writer,
    new ServiceRegistry(),
    undefined,
    {
      clock: frozenClock(CLOCK_ISO),
      workflowResolver: doingToDoneResolver(),
      sleep,
    },
  );
  return { exec, sleep };
}

/**
 * The production `set-label` composite (grounding 3dfa3379): set the label,
 * clear the aliases, mirror the label into them, bump updatedAt.
 */
function setLabelComposite(): GroundingDefinition {
  return gnd({
    type: GroundingType.COMPOSITE,
    steps: [
      gnd({
        id: "s-label",
        type: GroundingType.PROPERTY_SET,
        targetProperty: "exo__Asset_label",
        targetValueLiteral: "$input.label",
      }),
      gnd({
        id: "s-clear",
        type: GroundingType.PROPERTY_DELETE,
        targetProperty: "aliases",
      }),
      gnd({
        id: "s-alias",
        type: GroundingType.PROPERTY_APPEND,
        targetProperty: "aliases",
        appendExpression: "$input.label",
      }),
      gnd({
        id: "s-updated",
        type: GroundingType.PROPERTY_SET,
        targetProperty: "exo__Asset_updatedAt",
        targetValueSubstitution: "$nowLocal",
      }),
    ],
  });
}

const NEW_LABEL = { label: "Mode = new" };

function expectSetLabelApplied(written: string): void {
  for (const line of UNTOUCHED_LINES) expect(written).toContain(line);
  expect(written).toContain("exo__Asset_label: Mode = new");
  expect(written).toContain('  - "Mode = new"');
  expect(written).not.toContain("Mode = old");
  expect(written).toContain(`exo__Asset_updatedAt: ${CLOCK_ISO}`);
}

/** No write of the command may ever carry an asset without its identity. */
function expectNoWriteLostTheAsset(fs: Fs): void {
  const writes = fs.targetWritesContent();
  expect(writes.length).toBeGreaterThan(0);
  for (const content of writes) {
    expect(content).toContain(`exo__Asset_uid: ${ASSET_UID}`);
    expect(content).toContain("Body line that must survive.");
  }
}

/** One row per read-modify-write branch of the executor. */
const BRANCHES: {
  /** Suffix of the axis name: each branch owns its E3<tag> / E4<tag> pair. */
  tag: string;
  name: string;
  grounding: GroundingDefinition;
  check: (written: string) => void;
}[] = [
  {
    tag: "a",
    name: "property_set",
    grounding: gnd({
      type: GroundingType.PROPERTY_SET,
      targetProperty: "ems__Effort_parent",
      targetValueRef: "99999999-3779-4000-8000-000000000009",
    }),
    check: (w) =>
      expect(w).toContain(
        'ems__Effort_parent: "[[99999999-3779-4000-8000-000000000009]]"',
      ),
  },
  {
    tag: "b",
    name: "property_delete",
    grounding: gnd({
      type: GroundingType.PROPERTY_DELETE,
      targetProperty: "aliases",
    }),
    check: (w) => expect(w).not.toContain("aliases:"),
  },
  {
    tag: "c",
    name: "property_append",
    grounding: gnd({
      type: GroundingType.PROPERTY_APPEND,
      targetProperty: "aliases",
      appendExpression: "Second alias",
    }),
    check: (w) => {
      expect(w).toContain('  - "Mode = old"');
      expect(w).toContain('  - "Second alias"');
    },
  },
  {
    tag: "d",
    name: "property_replace",
    grounding: gnd({
      type: GroundingType.PROPERTY_REPLACE,
      targetProperty: "aliases",
      replaceFromExpression: "Mode = old",
      replaceToExpression: "Mode = replaced",
    }),
    check: (w) => {
      expect(w).toContain("Mode = replaced");
      expect(w).not.toContain('  - "Mode = old"');
    },
  },
  {
    tag: "e",
    name: "property_increment",
    grounding: gnd({
      type: GroundingType.PROPERTY_INCREMENT,
      targetProperty: "ems__Effort_votes",
      incrementBy: 1,
    }),
    check: (w) => expect(w).toContain("ems__Effort_votes: 4"),
  },
  {
    tag: "f",
    name: "property_shift",
    grounding: gnd({
      type: GroundingType.PROPERTY_SHIFT,
      targetProperty: "ems__Effort_plannedStartTimestamp",
      shiftDelta: "P1D",
    }),
    check: (w) =>
      expect(w).toContain(
        "ems__Effort_plannedStartTimestamp: 2026-06-02T09:00:00",
      ),
  },
  {
    tag: "g",
    name: "workflow_transition",
    grounding: gnd({
      type: GroundingType.WORKFLOW_TRANSITION,
      direction: "forward",
    }),
    check: (w) => expect(w).toContain(`ems__Effort_status: "[[${DONE_UID}]]"`),
  },
  {
    tag: "h",
    name: "body_template",
    grounding: gnd({
      type: GroundingType.BODY_TEMPLATE,
      bodyTemplate: "## New body",
    }),
    check: (w) => expect(w).toMatch(/---\n## New body$/),
  },
  {
    tag: "i",
    name: "service_call convertToTask",
    grounding: gnd({
      type: GroundingType.SERVICE_CALL,
      targetProperty: "convertToTask",
    }),
    check: (w) => expect(w).toContain('exo__Instance_class: ["[[ems__Task]]"]'),
  },
  {
    // The shape production grounding e8c1d18a ("Convert to project") ships:
    // serviceId `updateProperty` + a typed class ref.
    tag: "j",
    name: "service_call class flip to ems__Project",
    grounding: gnd({
      type: GroundingType.SERVICE_CALL,
      targetProperty: "updateProperty",
      targetValueRef: "ems__Project",
    }),
    check: (w) =>
      expect(w).toContain('exo__Instance_class: ["[[ems__Project]]"]'),
  },
];

describe("#4601 GroundingExecutor never rebuilds an asset from an empty read", () => {
  it("E1 set-label next to a writer that rewrites the asset in place: the read of the append step comes back empty, the asset keeps every key it had", async () => {
    const fs = makeFs(SEED);
    // The command's 2nd write is the `aliases` delete; the writer reacting to
    // it truncates the file just as the append step reads.
    fs.gapAfterWrite(2);
    const { exec } = makeExecutor(fs);

    const res = await exec.execute(
      setLabelComposite(),
      TARGET_IRI,
      FILE_PATH,
      NEW_LABEL,
    );

    expect(res.success).toBe(true);
    expectSetLabelApplied(fs.files.get(FILE_PATH) as string);
    expectNoWriteLostTheAsset(fs);
  });

  it("E2 set-label with the gap on each of its read positions in turn ends exactly as the undisturbed run", async () => {
    const clean = makeFs(SEED);
    const cleanRun = await makeExecutor(clean).exec.execute(
      setLabelComposite(),
      TARGET_IRI,
      FILE_PATH,
      NEW_LABEL,
    );
    expect(cleanRun.success).toBe(true);
    const expected = clean.files.get(FILE_PATH) as string;
    expectSetLabelApplied(expected);
    const positions = clean.targetReads();
    // 1 snapshot read + 1 read per step — the fixture is only meaningful if
    // every step really does read the target.
    expect(positions).toBe(5);

    for (let n = 1; n <= positions; n++) {
      const fs = makeFs(SEED);
      fs.gapOnRead(n);
      const res = await makeExecutor(fs).exec.execute(
        setLabelComposite(),
        TARGET_IRI,
        FILE_PATH,
        NEW_LABEL,
      );
      expect({ n, success: res.success, error: res.error }).toEqual({
        n,
        success: true,
        error: undefined,
      });
      expect({ n, content: fs.files.get(FILE_PATH) }).toEqual({
        n,
        content: expected,
      });
      expectNoWriteLostTheAsset(fs);
    }
  });

  it.each(BRANCHES)(
    "E3$tag $name — the gap on any of its reads changes nothing about the outcome",
    async ({ grounding, check }) => {
      const clean = makeFs(SEED);
      const cleanRun = await makeExecutor(clean).exec.execute(
        grounding,
        TARGET_IRI,
        FILE_PATH,
      );
      expect(cleanRun.success).toBe(true);
      const expected = clean.files.get(FILE_PATH) as string;
      check(expected);
      const positions = clean.targetReads();
      expect(positions).toBeGreaterThan(0);

      for (let n = 1; n <= positions; n++) {
        const fs = makeFs(SEED);
        fs.gapOnRead(n);
        const res = await makeExecutor(fs).exec.execute(
          grounding,
          TARGET_IRI,
          FILE_PATH,
        );
        expect({ n, success: res.success, error: res.error }).toEqual({
          n,
          success: true,
          error: undefined,
        });
        expect({ n, content: fs.files.get(FILE_PATH) }).toEqual({
          n,
          content: expected,
        });
      }
    },
  );

  it.each(BRANCHES)(
    "E4$tag $name — a target that stays empty is refused and nothing is written",
    async ({ grounding }) => {
      const fs = makeFs("");
      const { exec } = makeExecutor(fs);

      const res = await exec.execute(grounding, TARGET_IRI, FILE_PATH);

      expect(res.success).toBe(false);
      expect(res.error).toContain(EMPTY_READ_MESSAGE);
      expect(fs.writer.updateFile).not.toHaveBeenCalled();
      expect(fs.writer.writeFile).not.toHaveBeenCalled();
      expect(fs.files.get(FILE_PATH)).toBe("");
    },
  );

  it("E5 a pre-composite snapshot that was read as empty is not written back when a later step fails", async () => {
    const fs = makeFs(SEED);
    // Read 1 is the composite's rollback snapshot.
    fs.gapOnRead(1);
    const { exec } = makeExecutor(fs);

    const res = await exec.execute(
      gnd({
        type: GroundingType.COMPOSITE,
        steps: [
          gnd({
            id: "s-label",
            type: GroundingType.PROPERTY_SET,
            targetProperty: "exo__Asset_label",
            targetValueLiteral: "Relabelled",
          }),
          // A service_call to an unregistered service: fails without writing.
          gnd({
            id: "s-fail",
            type: GroundingType.SERVICE_CALL,
            targetProperty: "definitely-not-a-registered-service-4601",
          }),
        ],
      }),
      TARGET_IRI,
      FILE_PATH,
    );

    expect(res.success).toBe(false);
    const after = fs.files.get(FILE_PATH) as string;
    expect(after).toContain(`exo__Asset_uid: ${ASSET_UID}`);
    expect(after).toContain("Body line that must survive.");
    for (const content of fs.targetWritesContent()) {
      expect(content.length).toBeGreaterThan(0);
    }
  });

  it("E6 an empty target is re-read after 10, 40 and 150 ms before the refusal", async () => {
    const fs = makeFs("");
    const { exec, sleep } = makeExecutor(fs);

    const res = await exec.execute(
      BRANCHES[0].grounding,
      TARGET_IRI,
      FILE_PATH,
    );

    expect(res.success).toBe(false);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([10, 40, 150]);
    expect(fs.targetReads()).toBe(4);
  });

  it("E7 content that is back only on the last re-read is what the step works on", async () => {
    const fs = makeFs(SEED);
    fs.gapOnRead(1);
    fs.gapOnRead(2);
    fs.gapOnRead(3);
    const { exec, sleep } = makeExecutor(fs);

    const res = await exec.execute(
      BRANCHES[0].grounding,
      TARGET_IRI,
      FILE_PATH,
    );

    expect(res.success).toBe(true);
    BRANCHES[0].check(fs.files.get(FILE_PATH) as string);
    expectNoWriteLostTheAsset(fs);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it("E8 control: an undisturbed set-label never waits and reads the target once per step", async () => {
    const fs = makeFs(SEED);
    const { exec, sleep } = makeExecutor(fs);

    const res = await exec.execute(
      setLabelComposite(),
      TARGET_IRI,
      FILE_PATH,
      NEW_LABEL,
    );

    expect(res.success).toBe(true);
    expect(sleep).not.toHaveBeenCalled();
    expect(fs.targetReads()).toBe(5);
    expect(fs.targetWritesContent()).toHaveLength(4);
  });

  it("E9 a target that loses its content mid-composite: the step is refused and the pre-composite bytes are restored", async () => {
    const fs = makeFs(SEED);
    // After the command's 2nd write the file is empty and stays empty.
    fs.loseContentAfterWrite(2);
    const { exec } = makeExecutor(fs);

    const res = await exec.execute(
      setLabelComposite(),
      TARGET_IRI,
      FILE_PATH,
      NEW_LABEL,
    );

    expect(res.success).toBe(false);
    expect(res.error).toContain("Composite step 2 failed");
    expect(res.error).toContain(EMPTY_READ_MESSAGE);
    expect(fs.files.get(FILE_PATH)).toBe(SEED);
  });
});
