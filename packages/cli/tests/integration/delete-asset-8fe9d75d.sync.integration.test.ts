/**
 * @jest-environment node
 *
 * Requirement 8fe9d75d-2faf-4add-b75f-a3accecd6602 — how a `delete-asset`
 * deletion reaches the remote and the other devices. Drives the REAL
 * `deleteAssetCommand()`, `runExosyncParity` and `runExosyncSync` end-to-end
 * against the production-shape `FakeGitHubRepo` (real git blob SHAs,
 * `sha: null` tree deletion semantics) — no live remote is touched.
 *
 *   D16 device A: delete-asset → exosync-parity names the path as a local
 *       deletion awaiting push → `exosync push` removes it from the remote head
 *       (the same commit carries nothing else) → device B: `exosync pull`
 *       removes the file from its disk. `.trash/` is never pushed.
 *   D17 `exosync pull` on device A BEFORE any push does NOT bring the file
 *       back — a pull-only run defers the local deletion, it does not undo it —
 *       and the following `push` still delivers it.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { FakeGitHubRepo, mdAsset } from "../../../core/tests/unit/services/sync/fakeGitHub";

const { deleteAssetCommand } = await import("../../src/commands/delete-asset.js");
const { runExosyncSync } = await import("../../src/commands/exosync-sync.js");
const { runExosyncParity } = await import("../../src/commands/exosync-parity.js");

const ASSET_SPACE_CLASS_UID = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";
const OWNER = "test-owner";
const REPO = "test-repo";
const MOUNT = `assetspaces/${OWNER}/${REPO}`;
const UID = "a1b2c3d4-0000-4000-8000-00000000d016";
const KEEP_UID = "a1b2c3d4-0000-4000-8000-00000000d017";
const FILE = `notes/${UID}.md`;
const KEEP = `notes/${KEEP_UID}.md`;
const FAKE_PAT = "ghp_" + "D".repeat(36);

class ExitSignal extends Error {}

function makeDevice(): string {
  const vault = mkdtempSync(path.join(tmpdir(), "cli-8fe9d75d-sync-"));
  writeFileSync(
    path.join(vault, "space-decl.md"),
    `---\nexo__Asset_uid: decl-uid\nexo__Instance_class:\n  - "[[${ASSET_SPACE_CLASS_UID}]]"\nexo__AssetSpace_source: https://github.com/${OWNER}/${REPO}\n---\n\nDeclaration\n`,
  );
  for (const [rel, content] of [
    [FILE, mdAsset(UID, "created by mistake")],
    [KEEP, mdAsset(KEEP_UID, "keeps the repo non-empty")],
  ] as const) {
    const full = path.join(vault, MOUNT, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return vault;
}

describe("req 8fe9d75d: a delete-asset deletion reaches the remote and other devices", () => {
  let gh: InstanceType<typeof FakeGitHubRepo>;
  let deviceA: string;
  let deviceB: string;
  const restore: Array<{ mockRestore: () => void }> = [];

  beforeEach(async () => {
    gh = new FakeGitHubRepo({
      [FILE]: mdAsset(UID, "created by mistake"),
      [KEEP]: mdAsset(KEEP_UID, "keeps the repo non-empty"),
    });
    deviceA = makeDevice();
    deviceB = makeDevice();
    restore.push(
      jest.spyOn(console, "log").mockImplementation(() => {}),
      jest.spyOn(console, "error").mockImplementation(() => {}),
      jest.spyOn(process.stdout, "write").mockImplementation((() => true) as never),
      jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
        throw new ExitSignal(`exit ${code}`);
      }) as never),
    );
    expect(await sync(deviceA, "sync")).toBe(0);
    expect(await sync(deviceB, "sync")).toBe(0);
  });

  afterEach(() => {
    while (restore.length) restore.pop()!.mockRestore();
    rmSync(deviceA, { recursive: true, force: true });
    rmSync(deviceB, { recursive: true, force: true });
  });

  async function sync(vault: string, direction: "sync" | "push" | "pull", lines: string[] = []): Promise<number> {
    return runExosyncSync(
      direction,
      { vault, token: FAKE_PAT },
      { transportFactory: () => gh.transport(), out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), env: {} },
    );
  }

  async function deleteOnA(): Promise<void> {
    await deleteAssetCommand().parseAsync([`${MOUNT}/${FILE}`, "--vault", deviceA, "--yes"], {
      from: "user",
    });
    expect(existsSync(path.join(deviceA, MOUNT, FILE))).toBe(false);
    expect(existsSync(path.join(deviceA, ".trash", MOUNT, FILE))).toBe(true);
  }

  it("D16 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 parity names the local deletion; push removes it from the remote; pull on another device removes the file", async () => {
    await deleteOnA();

    const parity: string[] = [];
    await runExosyncParity(
      { vault: deviceA, token: FAKE_PAT },
      { transportFactory: () => gh.transport(), out: (l: string) => parity.push(l), err: (l: string) => parity.push(l), env: {} },
    );
    const parityText = parity.join("\n");
    expect(parityText).toContain(FILE);
    expect(parityText).toContain(`deferred-local-delete: ${FILE}`);

    expect(gh.headFiles().has(FILE)).toBe(true);
    expect(await sync(deviceA, "push")).toBe(0);
    expect(gh.headFiles().has(FILE)).toBe(false);
    expect(gh.headFiles().has(KEEP)).toBe(true);
    for (const p of gh.headFiles().keys()) expect(p).not.toContain(".trash");

    expect(existsSync(path.join(deviceB, MOUNT, FILE))).toBe(true);
    expect(await sync(deviceB, "pull")).toBe(0);
    expect(existsSync(path.join(deviceB, MOUNT, FILE))).toBe(false);
    expect(existsSync(path.join(deviceB, MOUNT, KEEP))).toBe(true);
  });

  it("D17 @req:8fe9d75d-2faf-4add-b75f-a3accecd6602 a pull before the push does not bring the file back; the next push still delivers the deletion", async () => {
    await deleteOnA();
    expect(await sync(deviceA, "pull")).toBe(0);
    expect(existsSync(path.join(deviceA, MOUNT, FILE))).toBe(false);
    expect(gh.headFiles().has(FILE)).toBe(true);
    expect(await sync(deviceA, "push")).toBe(0);
    expect(gh.headFiles().has(FILE)).toBe(false);
  });
});
