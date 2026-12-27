/**
 * The staging rename that took effect and still reported a failure keeps the
 * marker; a target filled by someone else before the rename does not.
 * `node:fs/promises` is replaced BEFORE the pipeline is imported.
 * Review r3 of PR #4798 (the probe of the reviewer, adopted as is).
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";

type Hook = ((op: "rename" | "mkdir", a: string, b: string) => Promise<boolean>) | null;
const h: { hook: Hook } = { hook: null };
const real = fs.promises;
jest.unstable_mockModule("node:fs/promises", () => ({
  ...real,
  default: real,
  mkdir: async (p: string, o?: fs.MakeDirectoryOptions) => {
    await h.hook?.("mkdir", String(p), "");
    return real.mkdir(p, o);
  },
  rename: async (a: string, b: string) => {
    await real.rename(a, b);
    if (await h.hook?.("rename", a, b)) throw new Error("EIO after the rename");
  },
}));
const { mountThroughStaging } = await import("../../src/services/store/mountPipeline.js");

describe("mountThroughStaging: a failure around the staging rename", () => {
  let v: string;
  beforeEach(() => {
    v = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rename-effect-")));
  });
  afterEach(() => {
    h.hook = null;
    fs.rmSync(v, { recursive: true, force: true });
  });
  const mount = () =>
    mountThroughStaging(
      {
        vaultPath: v,
        watermarkStore: { get: async () => null, set: async () => undefined },
        store: null,
        audienceGate: { check: async () => undefined },
        sha1: async (b: Uint8Array) => createHash("sha1").update(b).digest("hex"),
      } as never,
      {
        remote: { archive: async () => ({ commitSha: "a".repeat(40), files: [{ relPath: "a.md", content: new TextEncoder().encode("new") }] }) },
        host: "github.com", owner: "o", repo: "r", ref: "main",
        targetDir: path.join(v, "assetspaces/o/r"), maxBytes: 1e6,
      } as never,
    );
  const marker = () => fs.existsSync(path.join(v, ".exocortex/staging/o/r.json"));

  it("CL4 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 the rename took effect and reported a failure: the marker stays", async () => {
    h.hook = async (op, _a, b) => op === "rename" && b.endsWith("assetspaces/o/r");
    await expect(mount()).rejects.toThrow(/EIO after the rename/);
    expect(fs.readFileSync(path.join(v, "assetspaces/o/r/a.md"), "utf8")).toBe("new");
    expect(marker()).toBe(true);
  });

  it("CL5 @req:afc17753-8fc2-49c0-adb5-70a06d458bc7 staging gone and the target filled by someone else before the rename: the marker is dropped", async () => {
    const staging = path.join(v, ".exocortex/staging/o/r");
    let done = false;
    h.hook = async (op, a) => {
      if (!done && op === "mkdir" && a.endsWith("assetspaces/o") && fs.existsSync(path.join(staging, "a.md"))) {
        done = true;
        fs.rmSync(staging, { recursive: true });
        fs.mkdirSync(path.join(v, "assetspaces/o/r"), { recursive: true });
        fs.writeFileSync(path.join(v, "assetspaces/o/r/a.md"), "foreign");
      }
      return false;
    };
    await expect(mount()).rejects.toThrow();
    expect(done).toBe(true);
    expect(fs.readFileSync(path.join(v, "assetspaces/o/r/a.md"), "utf8")).toBe("foreign");
    expect(marker()).toBe(false);
  });
});
