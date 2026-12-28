/** @req:357efdab-66bc-5f0a-8d9f-7a3f0c17a46c — partial implementation.
 * Real Commander factory and actual files; explicit synthetic authority only. */
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  beforeAll,
  afterAll,
} from "@jest/globals";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { sessionEventAppendCommand } from "../../src/commands/session-event-append.js";
import {
  type SessionEventAuthority,
  type SessionEventGrant,
  type SessionEventReceipt,
  type AppendCheckpoint,
  type SessionEventSchema,
  type SourceProof,
} from "../../src/services/SessionEventAppend.js";
import { MetadataHelpers } from "@kitelev/exocortex-core";

const REQ = "@req:357efdab-66bc-5f0a-8d9f-7a3f0c17a46c";
const EFF = "086f71fa-dd30-4284-90cf-e609f2a6c461";
const TASK = "1b20a8f0-d745-4e93-91db-4531b3df120e";
const START = "3feab043-cd2c-4bac-a2ec-fccf511e7aaa";
const END = "952894d6-3fe0-4f9b-a149-4511b1b9e6f2";
const key = (n: number) =>
  `12345678-1234-4123-8123-${String(n).padStart(12, "0")}`;
const E = key(1),
  OTHER = key(2),
  ACTOR_A = key(3),
  ACTOR_B = key(4),
  PROFILE_A = key(5),
  PROFILE_B = key(6);
const R1 = key(11),
  R2 = key(12),
  R3 = key(13),
  R4 = key(14),
  R5 = key(15);
const schema: SessionEventSchema = {
  mode: "evt__Event_mode",
  effort: "evt__Event_effort",
  start: "evt__Event_start",
  profile: "evt__Event_profile",
  requestId: "evt__Event_requestId",
};
const at = "2026-12-27T10:00:00Z",
  later = "2026-12-27T10:15:00Z",
  recorded = new Date("2026-12-27T10:30:00Z");
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const content = (uid: string, cls: string) =>
  MetadataHelpers.buildFileContent(
    { exo__Asset_uid: uid, exo__Instance_class: [`[[${cls}]]`] },
    "",
  );
let root: string,
  effortFile: string,
  effortHash: string,
  a: SessionEventGrant,
  b: SessionEventGrant,
  revoked: boolean;
async function proof(path: string): Promise<SourceProof> {
  return { path, sha256: hash(await fs.readFile(path)) };
}
async function grant(
  name: string,
  actor: string,
  profile: string,
): Promise<SessionEventGrant> {
  const vault = join(root, name),
    writerDirectory = join(vault, "events");
  await fs.mkdir(writerDirectory, { recursive: true });
  return {
    actorUid: actor,
    profileUid: profile,
    vault,
    writerDirectory,
    writerOntologyUid: name === "a" ? key(7) : key(8),
    eventMode: true,
    schema,
    effort: await proof(effortFile),
    effortClasses: [EFF, TASK],
    admittedEvents: [],
    assertCurrent: async () => {
      if (revoked) throw Error("private denied fixture path");
    },
  };
}
function authority(g: SessionEventGrant): SessionEventAuthority {
  return { withGrant: async (_request, run) => run(g) };
}
async function command(
  g: SessionEventGrant | undefined,
  kind: "start" | "end",
  requestId: string,
  start?: string,
  effective = at,
  checkpoint?: (p: AppendCheckpoint) => Promise<void>,
  effort = E,
  clock = () => recorded,
): Promise<{ receipt?: SessionEventReceipt; error?: string }> {
  const out: { receipt?: SessionEventReceipt; error?: string } = {};
  const cmd = sessionEventAppendCommand({
    authority: g ? authority(g) : undefined,
    clock,
    checkpoint,
    output: (r) => {
      out.receipt = r;
    },
    failure: (code) => {
      out.error = code;
    },
  });
  await cmd.parseAsync(
    [
      "--kind",
      kind,
      "--effort",
      effort,
      "--request-id",
      requestId,
      "--effective-at",
      effective,
      ...(start ? ["--start", start] : []),
    ],
    { from: "user" },
  );
  return out;
}
const asset = (g: SessionEventGrant, id: string) =>
  join(g.writerDirectory, id + ".md");
async function files(g: SessionEventGrant) {
  return (await fs.readdir(g.writerDirectory))
    .filter((p) => p.endsWith(".md"))
    .sort();
}
beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(join(tmpdir(), "session-event-357efdab-")),
  );
  effortFile = join(root, E + ".md");
  await fs.writeFile(effortFile, content(E, EFF));
  effortHash = hash(await fs.readFile(effortFile));
  revoked = false;
  a = await grant("a", ACTOR_A, PROFILE_A);
  b = await grant("b", ACTOR_B, PROFILE_B);
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});
describe(REQ, () => {
  it("S1 default, unauthorized/invalid class refuse", async () => {
    expect(await command(undefined, "start", R1)).toEqual({ error: "denied" });
    expect(
      await command(a, "start", R1, undefined, at, undefined, OTHER),
    ).toEqual({ error: "denied" });
    await fs.writeFile(effortFile, content(E, START));
    a.effort = await proof(effortFile);
    expect(await command(a, "start", R1)).toEqual({ error: "denied" });
    expect(await files(a)).toEqual([]);
  });
  it("S2 same-time independent starts, B ends exact A, original unchanged", async () => {
    const one = (await command(a, "start", R1)).receipt!,
      two = (await command(b, "start", R1)).receipt!;
    expect(one.eventUid).not.toBe(two.eventUid);
    expect(one.start).toBe(one.eventUid);
    expect(two.start).toBe(two.eventUid);
    const pa = asset(a, one.eventUid),
      pb = asset(b, two.eventUid),
      ba = await fs.readFile(pa),
      bb = await fs.readFile(pb);
    b.admittedEvents = [await proof(pa)];
    const stop = (await command(b, "end", R2, one.start, later)).receipt!;
    expect(stop.start).toBe(one.start);
    expect(stop.kind).toBe("end");
    expect(await files(a)).toHaveLength(1);
    expect(await files(b)).toHaveLength(2);
    expect(await fs.readFile(pa)).toEqual(ba);
    expect(await fs.readFile(pb)).toEqual(bb);
    expect(hash(await fs.readFile(effortFile))).toBe(effortHash);
    const bytes = await fs.readFile(asset(b, stop.eventUid), "utf8");
    expect(bytes).toContain(END);
    expect(bytes).toContain(one.start);
    expect(bytes).toContain(PROFILE_B);
    expect(bytes).toContain(ACTOR_B);
    expect(bytes).not.toContain("ems__Effort_status");
  });
  it("S3 exact replay retains recorded time/bytes and rejects divergent key", async () => {
    const one = (await command(a, "start", R1)).receipt!,
      before = await fs.readFile(asset(a, one.eventUid));
    expect(
      await command(
        a,
        "start",
        R1,
        undefined,
        at,
        undefined,
        E,
        () => new Date("2026-12-28T10:00:00Z"),
      ),
    ).toEqual({ receipt: one });
    expect(await command(a, "start", R1, undefined, later)).toEqual({
      error: "collision",
    });
    expect(await fs.readFile(asset(a, one.eventUid))).toEqual(before);
    expect(await files(a)).toHaveLength(1);
  });
  it("S4 unknown start and earlier end refuse, equal time accepted", async () => {
    const one = (await command(a, "start", R1)).receipt!;
    expect(await command(b, "end", R2, one.start, later)).toEqual({
      error: "denied",
    });
    b.admittedEvents = [await proof(asset(a, one.eventUid))];
    expect(
      await command(b, "end", R2, one.start, "2026-12-27T09:59:00Z"),
    ).toEqual({ error: "invalid-request" });
    expect(await command(b, "end", R2, one.start, at)).toHaveProperty(
      "receipt.kind",
      "end",
    );
    expect(await files(b)).toHaveLength(1);
  });
  it("S5 local same-occurrence different-key END race, known end refuses", async () => {
    const one = (await command(a, "start", R1)).receipt!;
    const both = await Promise.all([
      command(a, "end", R2, one.start, later),
      command(a, "end", R3, one.start, later),
    ]);
    expect(both.filter((x) => x.receipt)).toHaveLength(1);
    expect(
      both.filter((x) => x.error === "already-ended-in-known-view"),
    ).toHaveLength(1);
    expect(
      await command(a, "end", both[0].receipt ? R2 : R3, one.start, later),
    ).toEqual({ receipt: both.find((x) => x.receipt)?.receipt });
    expect(await files(a)).toHaveLength(2);
  });
  it("S6 independent unseen END candidates remain immutable", async () => {
    const one = (await command(a, "start", R1)).receipt!;
    b.admittedEvents = [await proof(asset(a, one.eventUid))];
    const ea = (await command(a, "end", R2, one.start, later)).receipt!,
      eb = (await command(b, "end", R2, one.start, later)).receipt!;
    expect(ea.eventUid).not.toBe(eb.eventUid);
    expect(await files(a)).toHaveLength(2);
    expect(await files(b)).toHaveLength(1);
    a.admittedEvents = [await proof(asset(b, eb.eventUid))];
    expect(await command(a, "end", R3, one.start, later)).toEqual({
      error: "already-ended-in-known-view",
    });
    expect(hash(await fs.readFile(asset(b, eb.eventUid)))).toBe(eb.sha256);
  });
  it("S7 fault injection before/after staging/publish/before receipt, exactly once", async () => {
    for (const [i, p] of (
      [
        "before-stage",
        "after-stage",
        "before-publish",
        "after-publish",
        "before-receipt",
      ] as const
    ).entries()) {
      const k = [R1, R2, R3, R4, R5][i];
      expect(
        await command(a, "start", k, undefined, at, async (x) => {
          if (x === p) throw Error("interrupted");
        }),
      ).toEqual({ error: "recovery-required" });
      const one = (await command(a, "start", k)).receipt!;
      expect(one.recordedAt).toBe(recorded.toISOString());
      expect(await command(a, "start", k)).toEqual({ receipt: one });
      expect(hash(await fs.readFile(asset(a, one.eventUid)))).toBe(one.sha256);
    }
    expect(await files(a)).toHaveLength(5);
  });
  it("S8 same-key identical/divergent concurrency and invalid time", async () => {
    const same = await Promise.all([
      command(a, "start", R1),
      command(a, "start", R1),
    ]);
    expect(same[0]).toEqual(same[1]);
    expect(same[0].receipt).toBeDefined();
    const diff = await Promise.all([
      command(a, "start", R2),
      command(a, "start", R2, undefined, later),
    ]);
    expect(diff.filter((v) => v.receipt)).toHaveLength(1);
    expect(diff.filter((v) => v.error === "collision")).toHaveLength(1);
    expect(
      await command(a, "start", R3, undefined, "2026-02-30T10:00:00Z"),
    ).toEqual({ error: "invalid-request" });
    expect(
      await command(a, "start", R3, undefined, "2026-12-27T10:00:00"),
    ).toEqual({ error: "invalid-request" });
    expect(await files(a)).toHaveLength(2);
  });
  it("S9 revoke or source change before publish refuses", async () => {
    expect(
      await command(a, "start", R1, undefined, at, async (p) => {
        if (p === "before-publish") revoked = true;
      }),
    ).toEqual({ error: "denied" });
    expect(await files(a)).toEqual([]);
    revoked = false;
    expect(await command(a, "start", R1)).toHaveProperty("receipt");
    expect(
      await command(a, "start", R2, undefined, at, async (p) => {
        if (p === "before-publish") await fs.appendFile(effortFile, "changed");
      }),
    ).toEqual({ error: "denied" });
    expect(await files(a)).toHaveLength(1);
  });
  it("S10 historical area-only record unchanged, duplicate divergence refused", async () => {
    const legacy = join(a.writerDirectory, "legacy.md"),
      old = content(R5, END);
    await fs.writeFile(legacy, old);
    const one = (await command(a, "start", R1)).receipt!,
      copy = join(root, "copy.md");
    await fs.copyFile(asset(a, one.eventUid), copy);
    b.admittedEvents = [await proof(copy), await proof(asset(a, one.eventUid))];
    expect(await command(b, "end", R2, one.start, later)).toHaveProperty(
      "receipt",
    );
    expect(await fs.readFile(legacy, "utf8")).toBe(old);
    await fs.appendFile(copy, "tamper");
    b.admittedEvents = [await proof(copy), await proof(asset(a, one.eventUid))];
    expect(await command(b, "start", R3)).toEqual({ error: "collision" });
  });
  it.each(["0000-01-01T00:00:00+01:00", "9999-12-31T23:59:59-01:00"])(
    "S15 normalized UTC year boundary %s refuses before any journal",
    async (invalid) => {
      expect(await command(a, "start", R1, undefined, invalid)).toEqual({
        error: "invalid-request",
      });
      expect(await files(a)).toEqual([]);
      expect(await fs.readdir(a.vault)).toEqual(["events"]);
    },
  );
  it("S16 invalid recording clock refuses before any journal", async () => {
    expect(
      await command(
        a,
        "start",
        R1,
        undefined,
        at,
        undefined,
        E,
        () => new Date("+010000-01-01T00:00:00.000Z"),
      ),
    ).toEqual({ error: "invalid-request" });
    expect(await files(a)).toEqual([]);
    expect(await fs.readdir(join(a.vault, ".exocortex"))).not.toContain(
      "session-event-append",
    );
  });
  it("S17 valid offset normalizes and replay ignores changed recording clock", async () => {
    const one = (
      await command(a, "start", R1, undefined, "2026-12-27T15:00:00+05:00")
    ).receipt!;
    expect(one.effectiveAt).toBe("2026-12-27T10:00:00.000Z");
    expect(
      await command(
        a,
        "start",
        R1,
        undefined,
        at,
        undefined,
        E,
        () => new Date("+010000-01-01T00:00:00.000Z"),
      ),
    ).toEqual({ receipt: one });
  });
  it("S11 receipt intent is separate from final bytes, altered canonical timestamp refuses", async () => {
    const one = (await command(a, "start", R1)).receipt!,
      path = asset(a, one.eventUid),
      intent = join(
        a.vault,
        ".exocortex",
        "session-event-append",
        hash(Buffer.from(a.writerDirectory)),
        one.eventUid + ".intent",
      );
    expect((await fs.stat(path)).ino).not.toBe((await fs.stat(intent)).ino);
    const initial = await fs.readFile(path, "utf8"),
      saved = await fs.readFile(intent, "utf8");
    expect(initial).toBe(saved);
    expect(await fs.readdir(a.writerDirectory)).toEqual([one.eventUid + ".md"]);
    await fs.writeFile(
      path,
      initial.replaceAll(
        "2026-12-27T10:30:00.000Z",
        "2026-12-27T10:31:00.000Z",
      ),
    );
    expect(await command(a, "start", R1)).toEqual({ error: "collision" });
    expect(await fs.readFile(intent, "utf8")).toBe(saved);
  });
});

describe(REQ + " real child processes", () => {
  let bundleDir: string, bundle: string;
  beforeAll(async () => {
    bundleDir = await fs.mkdtemp(join(tmpdir(), "session-event-bundle-"));
    bundle = join(bundleDir, "child.cjs");
    const here = dirname(fileURLToPath(import.meta.url));
    const cli = resolve(here, "../..");
    execFileSync(
      process.execPath,
      [
        "-e",
        "require('esbuild').buildSync(JSON.parse(process.argv[1]))",
        JSON.stringify({
          entryPoints: [join(here, "session-event-append-357efdab.child.ts")],
          outfile: bundle,
          bundle: true,
          platform: "node",
          target: "node22",
          format: "cjs",
          alias: {
            "@kitelev/exocortex-core": resolve(cli, "../core/src/index.ts"),
            "@kitelev/exocortex-services": resolve(
              cli,
              "../services/src/index.ts",
            ),
          },
          logLevel: "silent",
        }),
      ],
      { cwd: cli, timeout: 20000 },
    );
  }, 30000);
  afterAll(async () => {
    if (bundleDir) await fs.rm(bundleDir, { recursive: true, force: true });
  });
  function child(
    g: SessionEventGrant,
    kind: "start" | "end",
    requestId: string,
    start?: string,
    crash?: AppendCheckpoint,
  ): Promise<{
    code: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
  }> {
    return new Promise((done, reject) => {
      const p = spawn(process.execPath, [bundle], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "",
        stderr = "";
      p.stdout.on("data", (x) => {
        stdout += x.toString();
      });
      p.stderr.on("data", (x) => {
        stderr += x.toString();
      });
      const timer = setTimeout(() => {
        p.kill("SIGKILL");
        reject(Error("Child timeout"));
      }, 15000);
      p.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      p.on("close", (code, signal) => {
        clearTimeout(timer);
        done({ code, signal, stdout, stderr });
      });
      p.stdin.end(
        JSON.stringify({
          root,
          grant: g,
          args: [
            "--kind",
            kind,
            "--effort",
            E,
            "--request-id",
            requestId,
            "--effective-at",
            kind === "start" ? at : later,
            ...(start ? ["--start", start] : []),
          ],
          crash,
        }),
      );
    });
  }
  it("S12 actual process death after durable intent and after publish, sequential recovery", async () => {
    for (const [i, p] of (
      ["after-stage", "after-publish", "before-receipt"] as const
    ).entries()) {
      const k = [R1, R2, R3][i];
      const dead = await child(a, "start", k, undefined, p);
      expect(dead.signal).toBe("SIGKILL");
      expect(dead.stdout).toBe("");
      const resumed = await child(a, "start", k);
      expect(resumed.code).toBe(0);
      const receipt = JSON.parse(resumed.stdout) as SessionEventReceipt;
      expect(receipt.recordedAt).toBe(recorded.toISOString());
      expect((await child(a, "start", k)).stdout).toBe(resumed.stdout);
      expect(hash(await fs.readFile(asset(a, receipt.eventUid)))).toBe(
        receipt.sha256,
      );
    }
    expect(await files(a)).toHaveLength(3);
  }, 30000);
  it("S13 actual independent process lock admits at most one known local END", async () => {
    const started = await child(a, "start", R1);
    expect(started.code).toBe(0);
    const receipt = JSON.parse(started.stdout) as SessionEventReceipt;
    const both = await Promise.all([
      child(a, "end", R2, receipt.start),
      child(a, "end", R3, receipt.start),
    ]);
    expect(both.filter((x) => x.code === 0)).toHaveLength(1);
    expect(
      both.filter(
        (x) => x.code !== 0 && x.stderr.includes("already-ended-in-known-view"),
      ),
    ).toHaveLength(1);
    expect(await files(a)).toHaveLength(2);
  }, 30000);
  it("S14 crash after END claim then concurrent distinct-key recovery never commits two ENDs", async () => {
    const started = await child(a, "start", R1);
    expect(started.code).toBe(0);
    const start = (JSON.parse(started.stdout) as SessionEventReceipt).start;
    // Actual SIGKILL after durable no-replace link, before its receipt.
    const dead = await child(a, "end", R2, start, "after-publish");
    expect(dead.signal).toBe("SIGKILL");
    const both = await Promise.all([
      child(a, "end", R2, start),
      child(a, "end", R3, start),
    ]);
    expect(both.filter((x) => x.code === 0)).toHaveLength(1);
    expect(await files(a)).toHaveLength(2);
    const recovered = await child(a, "end", R2, start);
    expect(recovered.code).toBe(0);
    expect((JSON.parse(recovered.stdout) as SessionEventReceipt).start).toBe(
      start,
    );
  }, 30000);
});
