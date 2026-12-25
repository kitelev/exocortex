/**
 * Integration tests for `exocortex apply-profile <profile-uid>` — the REAL
 * mount-state switch (Issue #3416, UI↔CLI parity).
 *
 * Uses a real on-disk fixture vault (matches `CliProfileResolver`
 * unit-test style) + the pure-logic seam `runApplyProfile` (returns a
 * `ApplyProfileResult` rather than calling `process.exit`). Tear-down scenarios
 * need NO network (unmount is pure `fs`); the materialise scenario injects a
 * fake mount (`pullAssetSpace` stubbed) so no GitHub tarball is fetched.
 *
 * Fixture layout invariant: each AssetSpace descriptor lives in its OWN parent
 * folder so the resolver's folder-map (keyed by descriptor parent folder)
 * captures every UID. Floor descriptors live inside their (always-materialised)
 * mount folder; the content (`testlib`) descriptor lives in a separate registry
 * folder so it survives a tear-down of the testlib mount folder.
 *
 * Revert-verify: the `[revert-verify] tear-down` scenario FAILS against the
 * pre-fix scaffold (which performed zero filesystem ops — the testlib folder
 * + `.gitmodules` entry would survive) and PASSES post-fix. Empirically
 * verified by stubbing `CliApplyProfileService.execute` to a no-op (mirrors the
 * scaffold): the assertion `existsSync(testlibMount) === false` fails.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import fs from "fs-extra";
import os from "os";
import path from "path";
import { mkdirSync, writeFileSync, existsSync, readFileSync, symlinkSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";

import type { ApplyPlan, IConfirmGate } from "@kitelev/exocortex-core";
import { runApplyProfile, applyProfileCommand } from "../../../src/commands/apply-profile.js";
import {
  ASSET_SPACE_CLASS_UID,
  PROFILE_CLASS_UID,
  TS_FLOOR_AS_UID_EXO,
  TS_FLOOR_AS_UID_EXOCMD,
  TS_FLOOR_AS_UID_SHARED_IDENTITIES,
} from "../../../src/services/CliProfileResolver.js";
import { CliApplyProfileService } from "../../../src/services/CliApplyProfileService.js";
import { BootstrapAssetSpaceService, REMOVING_ROOT } from "../../../src/services/BootstrapAssetSpaceService.js";
import { collectVaultSpecs } from "../../../src/commands/exosync-parity.js";
import { FileSystemVaultAdapter } from "../../../src/adapters/FileSystemVaultAdapter.js";
import { InvalidArgumentsError, VaultNotFoundError } from "../../../src/utils/errors/index.js";
import { ExitCodes } from "../../../src/utils/ExitCodes.js";
import {
  AssetSpaceStore,
  DEPENDENCY_KIND_REFERENCE_UID,
  PARKED_ROOT,
  watermarkForMountedTree,
} from "@kitelev/exocortex-core";
import { nodeMountBaseStore } from "../../../src/commands/exosync-sync.js";
import { nodeStoreFs, nodeStoreSha1 } from "../../../src/services/store/cliStore.js";
import { nodeWatermarkStore } from "../../../src/services/store/mountContext.js";

const TESTLIB_UID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const PROFILE_MINIMAL = "11111111-1111-1111-1111-111111111111"; // SDK floor + exocmd
const PROFILE_FULL = "22222222-2222-2222-2222-222222222222"; // floor + testlib
// Omits $exo (the only SDK-floor AS under floor={exo}) — R24 must refuse.
const PROFILE_MISSING_FLOOR = "33333333-3333-3333-3333-333333333333";
// Omits exocmd (declares $exo) — must NOT refuse: exocmd is optional, not floor.
const PROFILE_NO_EXOCMD = "66666666-6666-6666-6666-666666666666";
const MISSING_UID = "99999999-9999-9999-9999-999999999999";

// AssetSpace _source URLs whose `derivePath(_source)` == the mount folder.
const SRC_EXO = "https://github.com/kitelev/exoas-exo";
const SRC_EXOCMD = "https://github.com/kitelev/exoas-exocmd";
const SRC_SHARED = "https://github.com/kitelev/exoas-shared-identities";
const SRC_TESTLIB = "https://github.com/kitelev/exoas-testlib";

const MOUNT_EXO = "assetspaces/kitelev/exoas-exo";
const MOUNT_EXOCMD = "assetspaces/kitelev/exoas-exocmd";
const MOUNT_SHARED = "assetspaces/kitelev/exoas-shared-identities";
const MOUNT_TESTLIB = "assetspaces/kitelev/exoas-testlib";

interface AssetSpec {
  relPath: string;
  frontmatter: Record<string, unknown>;
}

/** Every file under `dir`, tree-relative, as bytes. */
function filesUnder(dir: string): Array<{ path: string; content: Uint8Array }> {
  const out: Array<{ path: string; content: Uint8Array }> = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else
        out.push({
          path: path.relative(dir, p).split(path.sep).join("/"),
          content: new Uint8Array(fs.readFileSync(p)),
        });
    }
  };
  walk(dir);
  return out;
}

/**
 * req 9000c1d8-9d32-47e3-848e-55f1c2cff8c1 — the watermark a sync of the mount folder's CURRENT files
 * would write: the folder holds no unsent edit, so a switch may remove it.
 */
async function writeCleanWatermark(root: string, mount: string): Promise<void> {
  const [, owner, repo] = mount.split("/");
  await nodeWatermarkStore(root).set(
    `${owner}/${repo}#main`,
    await watermarkForMountedTree({
      sha: "a".repeat(40),
      treeId: "",
      files: filesUnder(path.join(root, mount)),
      previous: null,
      sha1: nodeStoreSha1,
    }),
  );
}

async function writeAssets(root: string, assets: AssetSpec[]): Promise<void> {
  for (const a of assets) {
    const full = path.join(root, a.relPath);
    await fs.ensureDir(path.dirname(full));
    const lines = Object.entries(a.frontmatter).map(([k, v]) => {
      if (Array.isArray(v)) {
        return `${k}:\n${v.map((x) => `  - "${String(x)}"`).join("\n")}`;
      }
      if (typeof v === "string") return `${k}: "${v}"`;
      return `${k}: ${v}`;
    });
    await fs.writeFile(full, `---\n${lines.join("\n")}\n---\n`, "utf-8");
  }
}

function asDescriptor(uid: string, source: string): Record<string, unknown> {
  return {
    exo__Asset_uid: uid,
    exo__Asset_label: `AS ${uid.slice(0, 8)}`,
    exo__Instance_class: [`[[${ASSET_SPACE_CLASS_UID}|exo__AssetSpace]]`],
    exo__AssetSpace_source: source,
  };
}

function profile(
  uid: string,
  label: string,
  includes: string[],
): Record<string, unknown> {
  return {
    exo__Asset_uid: uid,
    exo__Asset_label: label,
    exo__Instance_class: [`[[${PROFILE_CLASS_UID}|exo__Profile]]`],
    exo__Profile_includes: includes.map((u) => `[[${u}]]`),
  };
}

/**
 * Build the fixture vault.
 *
 * @param testlibMaterialised whether `assetspaces/kitelev/exoas-testlib/` exists
 *   on disk (the content AssetSpace is "active"). Floor mount folders are always
 *   materialised (descriptors live inside them).
 */
async function makeFixtureVault(
  root: string,
  testlibMaterialised: boolean,
): Promise<void> {
  await fs.ensureDir(root);
  // Floor descriptors live INSIDE their (always-present) mount folders.
  await writeAssets(root, [
    {
      relPath: `${MOUNT_EXO}/${TS_FLOOR_AS_UID_EXO}.md`,
      frontmatter: asDescriptor(TS_FLOOR_AS_UID_EXO, SRC_EXO),
    },
    {
      relPath: `${MOUNT_EXOCMD}/${TS_FLOOR_AS_UID_EXOCMD}.md`,
      frontmatter: asDescriptor(TS_FLOOR_AS_UID_EXOCMD, SRC_EXOCMD),
    },
    {
      relPath: `${MOUNT_SHARED}/${TS_FLOOR_AS_UID_SHARED_IDENTITIES}.md`,
      frontmatter: asDescriptor(TS_FLOOR_AS_UID_SHARED_IDENTITIES, SRC_SHARED),
    },
    // testlib descriptor lives in a SEPARATE registry folder so it survives a
    // tear-down of the testlib mount folder (needed for switch-back/materialise).
    {
      relPath: `assetspaces/_registry/${TESTLIB_UID}.md`,
      frontmatter: asDescriptor(TESTLIB_UID, SRC_TESTLIB),
    },
    // Profiles.
    {
      relPath: `profiles/${PROFILE_MINIMAL}.md`,
      frontmatter: profile(PROFILE_MINIMAL, "Minimal (floor only)", [
        TS_FLOOR_AS_UID_EXO,
        TS_FLOOR_AS_UID_EXOCMD,
        TS_FLOOR_AS_UID_SHARED_IDENTITIES,
      ]),
    },
    {
      relPath: `profiles/${PROFILE_FULL}.md`,
      frontmatter: profile(PROFILE_FULL, "Full (floor + testlib)", [
        TS_FLOOR_AS_UID_EXO,
        TS_FLOOR_AS_UID_EXOCMD,
        TS_FLOOR_AS_UID_SHARED_IDENTITIES,
        TESTLIB_UID,
      ]),
    },
    {
      relPath: `profiles/${PROFILE_MISSING_FLOOR}.md`,
      // Omits $exo (the only SDK-floor AS under floor={exo}) → R24 must refuse.
      frontmatter: profile(PROFILE_MISSING_FLOOR, "Missing floor (no exo)", [
        TESTLIB_UID,
      ]),
    },
    {
      relPath: `profiles/${PROFILE_NO_EXOCMD}.md`,
      // Declares the full SDK floor but omits exocmd → must be ACCEPTED (#3426).
      frontmatter: profile(PROFILE_NO_EXOCMD, "SDK floor (no exocmd)", [
        TS_FLOOR_AS_UID_EXO,
        TS_FLOOR_AS_UID_SHARED_IDENTITIES,
        TESTLIB_UID,
      ]),
    },
  ]);

  if (testlibMaterialised) {
    const f = path.join(root, MOUNT_TESTLIB, "note.md");
    await fs.ensureDir(path.dirname(f));
    await fs.writeFile(f, "---\nexo__Asset_uid: cccccccc-0000-0000-0000-000000000000\n---\n");
  }

  // .gitmodules registry — entries for every currently-materialised mount.
  const entries = [
    [MOUNT_EXO, SRC_EXO],
    [MOUNT_EXOCMD, SRC_EXOCMD],
    [MOUNT_SHARED, SRC_SHARED],
  ];
  if (testlibMaterialised) entries.push([MOUNT_TESTLIB, SRC_TESTLIB]);
  const gm = entries
    .map(([p, u]) => `[submodule "${p}"]\n\tpath = ${p}\n\turl = ${u}\n`)
    .join("");
  await fs.writeFile(path.join(root, ".gitmodules"), gm, "utf-8");
  // req 9000c1d8-9d32-47e3-848e-55f1c2cff8c1 — every mounted folder starts synced (no unsent edit).
  for (const [p] of entries) await writeCleanWatermark(root, p);
}

const approvingGate: IConfirmGate = { confirmApply: async () => true };

describe("CLI — apply-profile real mount-state switch (Issue #3416)", () => {
  let vaultRoot: string;

  afterEach(async () => {
    if (vaultRoot) await fs.remove(vaultRoot);
  });

  async function setup(testlibMaterialised: boolean): Promise<void> {
    vaultRoot = await fs.mkdtemp(path.join(os.tmpdir(), "exocortex-cli-apply-"));
    await makeFixtureVault(vaultRoot, testlibMaterialised);
  }

  it("@req:919c4aeb-23cf-4aef-a954-0244db31c0bb [revert-verify] tear-down: switching to a narrower profile removes the AS folder + strips .gitmodules", async () => {
    await setup(/* testlibMaterialised */ true);
    const testlibMount = path.join(vaultRoot, MOUNT_TESTLIB);
    expect(existsSync(testlibMount)).toBe(true); // precondition

    const result = await runApplyProfile(
      PROFILE_MINIMAL,
      { vault: vaultRoot, yes: true, verbose: false },
      { confirmGate: approvingGate, out: () => {}, err: () => {} },
    );

    expect(result.exitCode).toBe(ExitCodes.SUCCESS);
    // Real mutation: testlib torn down.
    expect(existsSync(testlibMount)).toBe(false);
    // Floor mounts untouched.
    expect(existsSync(path.join(vaultRoot, MOUNT_EXO))).toBe(true);
    expect(existsSync(path.join(vaultRoot, MOUNT_EXOCMD))).toBe(true);
    expect(existsSync(path.join(vaultRoot, MOUNT_SHARED))).toBe(true);
    // .gitmodules: testlib stanza stripped, floor stanzas preserved.
    const gm = readFileSync(path.join(vaultRoot, ".gitmodules"), "utf-8");
    expect(gm).not.toContain(`"${MOUNT_TESTLIB}"`);
    expect(gm).toContain(`"${MOUNT_EXO}"`);
    expect(gm).toContain(`"${MOUNT_EXOCMD}"`);
    // testlib descriptor (in registry) survives for switch-back.
    expect(existsSync(path.join(vaultRoot, "assetspaces/_registry", `${TESTLIB_UID}.md`))).toBe(true);
  });

  it("[revert-verify proof] a no-op execute (scaffold-equivalent) leaves the folder in place", async () => {
    await setup(true);
    const testlibMount = path.join(vaultRoot, MOUNT_TESTLIB);
    const noopFactory = (
      _opts: unknown,
      vp: string,
    ): CliApplyProfileService => {
      const svc = new CliApplyProfileService({ vaultPath: vp });
      // Simulate the pre-fix scaffold: build a real plan but execute nothing.
      // Result in the production shape (`parked` exists since req d4ccc901 /
      // PR #4033; the command reads it for the summary — ems__Bug 0057f5c9).
      jest
        .spyOn(svc, "execute")
        .mockResolvedValue({ destroyed: [], parked: [], materialized: [] });
      return svc;
    };
    const result = await runApplyProfile(
      PROFILE_MINIMAL,
      { vault: vaultRoot, yes: true, verbose: false },
      {
        confirmGate: approvingGate,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        applyServiceFactory: noopFactory as any,
        out: () => {},
        err: () => {},
      },
    );
    expect(result.exitCode).toBe(ExitCodes.SUCCESS);
    // Pre-fix behaviour: folder NOT removed (proves the real execute is doing the work).
    expect(existsSync(testlibMount)).toBe(true);
  });

  it("@req:7dea2191-12ca-447a-b1f1-23dbc99272d1 materialise: switching to a wider profile pulls the AS via (faked) tarball + adds .gitmodules", async () => {
    await setup(/* testlibMaterialised */ false);
    const testlibMount = path.join(vaultRoot, MOUNT_TESTLIB);
    expect(existsSync(testlibMount)).toBe(false); // precondition

    // Fake mount: stub `pullAssetSpace` (the only network op) to materialise a
    // folder locally; unmount + ensureGitmodulesEntry stay real (pure fs).
    const realMount = new BootstrapAssetSpaceService();
    const pullSpy = jest
      .spyOn(realMount, "pullAssetSpace")
      .mockImplementation(async (_url, _ref, targetDir) => {
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(path.join(targetDir, "pulled.md"), "---\n---\n");
        return { sha: "deadbeef", fileCount: 1 };
      });

    const factory = (_opts: unknown, vp: string): CliApplyProfileService =>
      new CliApplyProfileService({ vaultPath: vp, mount: realMount });

    const result = await runApplyProfile(
      PROFILE_FULL,
      { vault: vaultRoot, yes: true, verbose: false },
      {
        confirmGate: approvingGate,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        applyServiceFactory: factory as any,
        out: () => {},
        err: () => {},
      },
    );

    expect(result.exitCode).toBe(ExitCodes.SUCCESS);
    expect(pullSpy).toHaveBeenCalledTimes(1);
    // pulled into the derived mount folder (HTTPS-normalised URL).
    expect(pullSpy.mock.calls[0][0]).toBe(SRC_TESTLIB);
    expect(existsSync(testlibMount)).toBe(true);
    const gm = readFileSync(path.join(vaultRoot, ".gitmodules"), "utf-8");
    expect(gm).toContain(`"${MOUNT_TESTLIB}"`);
  });

  it("E1 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 the mount step of apply-profile goes through the mount pipeline: a held vault lock stops it before any network request", async () => {
    await setup(/* testlibMaterialised */ false);
    // another live process holds the vault lock
    const holder = JSON.stringify({
      pid: process.ppid,
      purpose: "mount other",
      since: new Date().toISOString(),
    });
    mkdirSync(path.join(vaultRoot, ".exocortex"), { recursive: true });
    writeFileSync(path.join(vaultRoot, ".exocortex", "exosync.lock"), holder);
    const storeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "exocortex-cli-apply-store-"));
    const saved = {
      wait: process.env.EXOCORTEX_VAULT_LOCK_WAIT_MS,
      store: process.env.EXOCORTEX_STORE_ROOT,
      fetch: globalThis.fetch,
    };
    process.env.EXOCORTEX_VAULT_LOCK_WAIT_MS = "0";
    process.env.EXOCORTEX_STORE_ROOT = storeRoot;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      throw new Error("this test makes no network request");
    }) as typeof fetch;
    const errs: string[] = [];
    let exitCode: number | undefined;
    try {
      // The production service factory (no `applyServiceFactory`): the same
      // wiring the command runs.
      exitCode = (
        await runApplyProfile(
          PROFILE_FULL,
          { vault: vaultRoot, yes: true, verbose: false },
          { confirmGate: approvingGate, out: () => {}, err: (l: string) => errs.push(l) },
        )
      ).exitCode;
    } catch (e) {
      errs.push(e instanceof Error ? e.message : String(e));
    } finally {
      if (saved.wait === undefined) delete process.env.EXOCORTEX_VAULT_LOCK_WAIT_MS;
      else process.env.EXOCORTEX_VAULT_LOCK_WAIT_MS = saved.wait;
      if (saved.store === undefined) delete process.env.EXOCORTEX_STORE_ROOT;
      else process.env.EXOCORTEX_STORE_ROOT = saved.store;
      globalThis.fetch = saved.fetch;
      await fs.remove(storeRoot);
    }
    expect(exitCode).not.toBe(ExitCodes.SUCCESS);
    expect(requests).toBe(0);
    expect(errs.join("\n")).toContain(`is locked by pid ${process.ppid} (mount other`);
    expect(existsSync(path.join(vaultRoot, MOUNT_TESTLIB))).toBe(false);
  });

  it("idempotent no-op: switching to a profile already in mount-state mutates nothing", async () => {
    await setup(/* testlibMaterialised */ true);
    const result = await runApplyProfile(
      PROFILE_FULL, // floor + testlib == current disk state
      { vault: vaultRoot, yes: true, verbose: false },
      { confirmGate: approvingGate, out: () => {}, err: () => {} },
    );
    expect(result.exitCode).toBe(ExitCodes.SUCCESS);
    expect(result.stdout.join("\n")).toContain("no-op");
    // All mounts still present, .gitmodules unchanged.
    expect(existsSync(path.join(vaultRoot, MOUNT_TESTLIB))).toBe(true);
    const gm = readFileSync(path.join(vaultRoot, ".gitmodules"), "utf-8");
    expect(gm).toContain(`"${MOUNT_TESTLIB}"`);
  });

  it("R24 TS-floor guard: excluding $exo (the SDK floor) refuses with OPERATION_FAILED + no mutation", async () => {
    await setup(/* testlibMaterialised */ true);
    const testlibMount = path.join(vaultRoot, MOUNT_TESTLIB);
    const result = await runApplyProfile(
      PROFILE_MISSING_FLOOR, // omits $exo (the only SDK-floor AS, floor={exo})
      { vault: vaultRoot, yes: true, verbose: false },
      { confirmGate: approvingGate, out: () => {}, err: () => {} },
    );
    expect(result.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(result.stderr.join("\n")).toContain("TS-floor");
    // No mutation occurred (refused before execute).
    expect(existsSync(testlibMount)).toBe(true);
    expect(existsSync(path.join(vaultRoot, MOUNT_EXO))).toBe(true);
  });

  it("[#3426] CLI accepts a profile that omits exocmd — no R24 refusal (exocmd is NOT the SDK floor)", async () => {
    await setup(/* testlibMaterialised */ true);
    const result = await runApplyProfile(
      PROFILE_NO_EXOCMD, // declares the full SDK floor, omits exocmd
      { vault: vaultRoot, yes: true, verbose: false },
      { confirmGate: approvingGate, out: () => {}, err: () => {} },
    );
    // Pre-#3426 this refused with OPERATION_FAILED + "TS-floor". Now accepted.
    expect(result.exitCode).toBe(ExitCodes.SUCCESS);
    expect(result.stderr.join("\n")).not.toContain("TS-floor");
    // SDK-floor mounts remain; exocmd (no longer floor-protected, not declared)
    // is treated as an ordinary AssetSpace and torn down.
    expect(existsSync(path.join(vaultRoot, MOUNT_EXO))).toBe(true);
    expect(existsSync(path.join(vaultRoot, MOUNT_SHARED))).toBe(true);
    expect(existsSync(path.join(vaultRoot, MOUNT_EXOCMD))).toBe(false);
  });

  it("refuse without --yes: gate declines, exit 0, no mutation", async () => {
    await setup(/* testlibMaterialised */ true);
    const testlibMount = path.join(vaultRoot, MOUNT_TESTLIB);
    const result = await runApplyProfile(
      PROFILE_MINIMAL,
      { vault: vaultRoot, yes: false, verbose: false },
      { out: () => {}, err: () => {} }, // real HeadlessConfirmGate (refuses)
    );
    expect(result.exitCode).toBe(ExitCodes.SUCCESS);
    expect(existsSync(testlibMount)).toBe(true); // not torn down
  });

  it("--verbose surfaces the real plan to the gate (tear-down count visible)", async () => {
    await setup(/* testlibMaterialised */ true);
    const seen: { plan?: ApplyPlan } = {};
    const recordingGate: IConfirmGate = {
      confirmApply: async (plan) => {
        seen.plan = plan;
        return false; // decline so nothing mutates
      },
    };
    await runApplyProfile(
      PROFILE_MINIMAL,
      { vault: vaultRoot, yes: false, verbose: true },
      { confirmGate: recordingGate, out: () => {}, err: () => {} },
    );
    expect(seen.plan?.targetProfileUid).toBe(PROFILE_MINIMAL);
    expect(seen.plan?.targetProfileLabel).toBe("Minimal (floor only)");
    expect(seen.plan?.assetSpacesBeingTornDown.map((t) => t.asUid)).toContain(
      TESTLIB_UID,
    );
  });

  it("--vault <invalid-path> → throws VaultNotFoundError", async () => {
    await setup(true);
    await expect(
      runApplyProfile(
        PROFILE_MINIMAL,
        { vault: "/does/not/exist-xyz-123", yes: true, verbose: false },
        { confirmGate: approvingGate, out: () => {}, err: () => {} },
      ),
    ).rejects.toBeInstanceOf(VaultNotFoundError);
  });

  it("unknown profile UID → throws InvalidArgumentsError", async () => {
    await setup(true);
    await expect(
      runApplyProfile(
        MISSING_UID,
        { vault: vaultRoot, yes: true, verbose: false },
        { confirmGate: approvingGate, out: () => {}, err: () => {} },
      ),
    ).rejects.toBeInstanceOf(InvalidArgumentsError);
  });

  it("degraded resolver outcome refuses with OPERATION_FAILED", async () => {
    await setup(true);
    const fakeResolver = {
      resolveFilter: async () => ({
        outcome: "degraded" as const,
        reason: "synthetic — no AS-folder overlap",
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    const result = await runApplyProfile(
      PROFILE_MINIMAL,
      { vault: vaultRoot, yes: true, verbose: false },
      {
        confirmGate: approvingGate,
        resolverFactory: () => fakeResolver,
        out: () => {},
        err: () => {},
      },
    );
    expect(result.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(result.stderr.join("\n")).toContain("degraded");
  });

  it("command surface registers --vault/--yes/--verbose/--ref/--token flags", () => {
    const cmd = applyProfileCommand();
    const optionNames = cmd.options.map((o) => o.long);
    expect(optionNames).toContain("--vault");
    expect(optionNames).toContain("--yes");
    expect(optionNames).toContain("--verbose");
    expect(optionNames).toContain("--ref");
    expect(optionNames).toContain("--token");
    expect(cmd.description()).toContain("Apply");
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Issue #3511 — central-registry profile resolution (EKA Alpha 16-repo schema)
//
// Reproduces the shipped-engine failure: a vault whose AssetSpace descriptors
// ALL live in one central registry repo (kitelev/exoas-registry) — NOT
// self-describing co-located. The profile declares only a LEAF AssetSpace
// (exoas-exodev); the full effective set comes from the registry's
// `exo__AssetSpace_dependsOn` DAG. The TS-floor ($exo) descriptor's UID is the
// EKA registry UID (≠ the legacy hardcoded floor UID) and is reached
// transitively via dependsOn.
//
// Pre-fix (origin/main): the resolver keyed folderMap by descriptor parent
// folder → all 18 registry descriptors collapse to one key → "zero AssetSpace
// folder overlap → degraded" → apply REFUSED. These tests assert SUCCESS, so
// they FAIL on origin/main and PASS post-fix (revert-verify discipline).
// ───────────────────────────────────────────────────────────────────────────
describe("CLI — central-registry profile resolution (Issue #3511)", () => {
  // Leaf AssetSpace declared by the profile; the rest come via dependsOn.
  const AS_EXODEV = "766b36db-bfa2-460c-8b24-b71646b46788";
  const AS_SHARED_PRIVATE = "0857de05-7158-4988-a6e3-9fb47a267649";
  const AS_PUBLIC = "f80bb130-7d05-4399-8407-467be8bfbfc9";
  // EKA registry $exo descriptor — a DIFFERENT UID than the legacy floor
  // (TS_FLOOR_AS_UID_EXO), but namespace "exo" → satisfies the floor.
  const AS_EXO_EKA = "e5c47526-e72f-42e3-8535-3d243dd2db94";
  const AS_W3C = "01ef516e-c697-4988-b86c-472574e13cdc";
  const AS_REGISTRY = "effff928-67e9-44b7-927f-2cf7e222200a";
  const AS_PROFILES = "9edefb13-abd8-44ee-a478-754c035c8bc1";
  // ems__Bug 8de172ca — the PRIVATE profiles catalog (personal/work/bot
  // profiles moved out of the public repo on 2026-11-14). Same role as
  // AS_PROFILES, different namespace.
  const AS_PROFILES_PRIVATE = "e11dad30-2d09-4a1f-8e8c-7d75fa0d3c8e";
  const PROFILE_EXODEV = "62338881-a9ff-4b46-b56c-538a1deb2185";

  const SRC = {
    exo: "https://github.com/kitelev/exoas-exo",
    w3c: "https://github.com/kitelev/exoas-w3c-aggregated",
    public: "https://github.com/kitelev/exoas-public",
    sharedPrivate: "https://github.com/kitelev/exoas-shared-private",
    exodev: "https://github.com/kitelev/exoas-exodev",
    registry: "https://github.com/kitelev/exoas-registry",
    profiles: "https://github.com/kitelev/exoas-profiles",
    profilesPrivate: "https://github.com/kitelev/exoas-profiles-private",
  };
  const MOUNT = {
    exo: "assetspaces/kitelev/exoas-exo",
    exodev: "assetspaces/kitelev/exoas-exodev",
    sharedPrivate: "assetspaces/kitelev/exoas-shared-private",
    public: "assetspaces/kitelev/exoas-public",
    w3c: "assetspaces/kitelev/exoas-w3c-aggregated",
    registry: "assetspaces/kitelev/exoas-registry",
    profiles: "assetspaces/kitelev/exoas-profiles",
    profilesPrivate: "assetspaces/kitelev/exoas-profiles-private",
  };
  // The registry repo mounts at MOUNT.registry; its descriptors live under a
  // `registry/` namespace subfolder (co-location invariant). ALL descriptors —
  // for exo, exodev, etc — physically live HERE, not in their own repos.
  const REGISTRY_DIR = `${MOUNT.registry}/registry`;

  /** Registry descriptor with source + namespace + optional dependsOn. */
  function regDescriptor(
    uid: string,
    source: string,
    namespace: string,
    dependsOn: string[] = [],
  ): AssetSpec {
    const fm: Record<string, unknown> = {
      exo__Asset_uid: uid,
      exo__Asset_label: `kitelev/${namespace}`,
      exo__Instance_class: [`[[${ASSET_SPACE_CLASS_UID}|exo__AssetSpace]]`],
      exo__AssetSpace_source: source,
      exo__AssetSpace_namespace: namespace,
    };
    if (dependsOn.length > 0) {
      fm["exo__AssetSpace_dependsOn"] = dependsOn.map((u) => `[[${u}]]`);
    }
    return { relPath: `${REGISTRY_DIR}/${uid}.md`, frontmatter: fm };
  }

  let vaultRoot: string;

  afterEach(async () => {
    if (vaultRoot) await fs.remove(vaultRoot);
  });

  /**
   * @param privateCatalog ems__Bug 8de172ca production shape: the profile lives
   *   in the PRIVATE catalog `exoas-profiles-private` (namespace
   *   `profiles-private`), which is mounted alongside the public one and is
   *   included by no profile — exactly the state after the 2026-11-14 move.
   */
  async function makeRegistryVault(
    opts: { privateCatalog?: boolean } = {},
  ): Promise<void> {
    vaultRoot = await fs.mkdtemp(path.join(os.tmpdir(), "exocortex-cli-reg-"));
    await fs.ensureDir(vaultRoot);
    const profileHome = opts.privateCatalog
      ? `${MOUNT.profilesPrivate}/profiles-private`
      : `${MOUNT.profiles}/profiles`;

    // 18-descriptor-style central registry (trimmed to the relevant DAG).
    await writeAssets(vaultRoot, [
      regDescriptor(AS_EXO_EKA, SRC.exo, "exo", [AS_W3C]),
      regDescriptor(AS_W3C, SRC.w3c, "w3c-aggregated"),
      regDescriptor(AS_PUBLIC, SRC.public, "public", [AS_EXO_EKA]),
      regDescriptor(AS_SHARED_PRIVATE, SRC.sharedPrivate, "shared-private", [
        AS_PUBLIC,
      ]),
      regDescriptor(AS_EXODEV, SRC.exodev, "exodev", [AS_SHARED_PRIVATE]),
      regDescriptor(AS_REGISTRY, SRC.registry, "registry", [AS_EXO_EKA]),
      regDescriptor(AS_PROFILES, SRC.profiles, "profiles", [
        AS_REGISTRY,
        AS_EXO_EKA,
      ]),
      ...(opts.privateCatalog
        ? [
            regDescriptor(
              AS_PROFILES_PRIVATE,
              SRC.profilesPrivate,
              "profiles-private",
              [AS_PROFILES, AS_REGISTRY, AS_EXO_EKA],
            ),
          ]
        : []),
      // Profile lives in a profiles repo; declares only the LEAF AssetSpace.
      {
        relPath: `${profileHome}/${PROFILE_EXODEV}.md`,
        frontmatter: {
          exo__Asset_uid: PROFILE_EXODEV,
          exo__Asset_label: "$$kitelev-exodev",
          exo__Instance_class: [`[[${PROFILE_CLASS_UID}|exo__Profile]]`],
          exo__Profile_includes: [`[[${AS_EXODEV}]]`],
        },
      },
    ]);

    // Currently-mounted: exo + registry + profiles (post bootstrap + 2×add),
    // plus the private catalog when requested.
    // The dependency repos (exodev/shared-private/public/w3c) are NOT mounted.
    const mounted: Array<[string, string]> = [
      [MOUNT.exo, SRC.exo],
      [MOUNT.registry, SRC.registry],
      [MOUNT.profiles, SRC.profiles],
      ...(opts.privateCatalog
        ? ([[MOUNT.profilesPrivate, SRC.profilesPrivate]] as Array<
            [string, string]
          >)
        : []),
    ];
    for (const [m] of mounted) {
      await fs.ensureDir(path.join(vaultRoot, m));
      await fs.writeFile(
        path.join(vaultRoot, m, ".mounted"),
        "placeholder so the folder exists on disk\n",
      );
    }
    const gm = mounted
      .map(([p, u]) => `[submodule "${p}"]\n\tpath = ${p}\n\turl = ${u}\n`)
      .join("");
    await fs.writeFile(path.join(vaultRoot, ".gitmodules"), gm, "utf-8");
  }

  it("@req:a23e8e34-b4f2-49d9-8b1b-0c3acc3a65e7 resolves the profile WITHOUT degraded/refuse and materialises the transitive dependsOn closure", async () => {
    await makeRegistryVault();

    // Fake mount: stub the only network op so no GitHub tarball is fetched.
    const realMount = new BootstrapAssetSpaceService();
    const pullSpy = jest
      .spyOn(realMount, "pullAssetSpace")
      .mockImplementation(async (_url, _ref, targetDir) => {
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(path.join(targetDir, "pulled.md"), "---\n---\n");
        return { sha: "deadbeef", fileCount: 1 };
      });
    const factory = (_opts: unknown, vp: string): CliApplyProfileService =>
      new CliApplyProfileService({ vaultPath: vp, mount: realMount });

    const stderr: string[] = [];
    const result = await runApplyProfile(
      PROFILE_EXODEV,
      { vault: vaultRoot, yes: true, verbose: false },
      {
        confirmGate: approvingGate,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        applyServiceFactory: factory as any,
        out: () => {},
        err: (m) => stderr.push(m),
      },
    );

    // PRE-FIX (origin/main): resolver returns `degraded` → OPERATION_FAILED.
    expect(result.exitCode).toBe(ExitCodes.SUCCESS);
    expect(stderr.join("\n")).not.toContain("degraded");
    expect(stderr.join("\n")).not.toContain("TS-floor");

    // The 4 unmounted transitive deps are cloned on-demand; $exo is already
    // mounted, so it is NOT re-pulled.
    const pulledUrls = pullSpy.mock.calls.map((c) => c[0]).sort();
    expect(pulledUrls).toEqual(
      [SRC.exodev, SRC.public, SRC.sharedPrivate, SRC.w3c].sort(),
    );
    // exoas-exo stays mounted (floor protected, reached via dependsOn).
    expect(existsSync(path.join(vaultRoot, MOUNT.exo))).toBe(true);
    // exoas-exodev (the declared leaf) is now materialised.
    expect(existsSync(path.join(vaultRoot, MOUNT.exodev))).toBe(true);
    // CATALOG-KEEP (issue #3511): the registry + profiles repos that hold the
    // descriptors/profiles MUST survive — tearing them down would `rm` the
    // source of truth for any future profile switch (one-level self-brick).
    expect(existsSync(path.join(vaultRoot, MOUNT.registry))).toBe(true);
    expect(existsSync(path.join(vaultRoot, MOUNT.profiles))).toBe(true);
  });

  it("[revert-verify] ems__Bug 8de172ca: the PRIVATE profiles catalog (namespace `profiles-private`) survives a leaf-profile apply and still resolves the profile afterwards", async () => {
    await makeRegistryVault({ privateCatalog: true });

    const realMount = new BootstrapAssetSpaceService();
    jest
      .spyOn(realMount, "pullAssetSpace")
      .mockImplementation(async (_url, _ref, targetDir) => {
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(path.join(targetDir, "pulled.md"), "---\n---\n");
        return { sha: "deadbeef", fileCount: 1 };
      });
    const factory = (_opts: unknown, vp: string): CliApplyProfileService =>
      new CliApplyProfileService({ vaultPath: vp, mount: realMount });

    const stderr: string[] = [];
    const result = await runApplyProfile(
      PROFILE_EXODEV,
      { vault: vaultRoot, yes: true, verbose: false },
      {
        confirmGate: approvingGate,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        applyServiceFactory: factory as any,
        out: () => {},
        err: (m) => stderr.push(m),
      },
    );
    expect(result.exitCode).toBe(ExitCodes.SUCCESS);

    // The profile is included by no profile's closure; strict replace would
    // tear its catalog down — the one-level self-brick CATALOG-KEEP prevents.
    // PRE-FIX: the folder is gone (torn down or parked).
    expect(
      existsSync(
        path.join(
          vaultRoot,
          MOUNT.profilesPrivate,
          "profiles-private",
          `${PROFILE_EXODEV}.md`,
        ),
      ),
    ).toBe(true);
    // Public catalogs keep surviving as before.
    expect(existsSync(path.join(vaultRoot, MOUNT.registry))).toBe(true);
    expect(existsSync(path.join(vaultRoot, MOUNT.profiles))).toBe(true);

    // The point of the guard: the NEXT apply can still find the profile.
    const { CliProfileResolver } =
      await import("../../../src/services/CliProfileResolver.js");
    const again = await new CliProfileResolver({
      vaultPath: vaultRoot,
    }).resolveFilter(PROFILE_EXODEV);
    expect(again.outcome).toBe("engaged");
  });

  it("[revert-verify] ems__Bug 0057f5c9: a parks-only plan is executed (not reported as no-op) and the soft AssetSpace lands in .exocortex/parked/", async () => {
    // Production shape: everything the target profile needs is already mounted
    // (exo + its dependsOn w3c; the catalogs are kept), and one extra mounted
    // AssetSpace is reachable only through a SOFT (`DependencyKindReference`)
    // edge — so the plan is exactly one park: no destroy, no materialize.
    const AS_SOFT = "5b0c9e7a-3d41-4f8e-a2b6-9c7d1e4f0a35";
    const PROFILE_CORE = "4c5d9b62-1a3e-4f7b-9c2d-8e1f0a3b6c47";
    const softSrc = "https://github.com/kitelev/exoas-soft";
    const softMount = "assetspaces/kitelev/exoas-soft";
    vaultRoot = await fs.mkdtemp(path.join(os.tmpdir(), "exocortex-cli-park-"));
    const soft = regDescriptor(AS_SOFT, softSrc, "soft");
    await writeAssets(vaultRoot, [
      regDescriptor(AS_EXO_EKA, SRC.exo, "exo", [AS_W3C]),
      regDescriptor(AS_W3C, SRC.w3c, "w3c-aggregated"),
      regDescriptor(AS_REGISTRY, SRC.registry, "registry", [AS_EXO_EKA]),
      regDescriptor(AS_PROFILES, SRC.profiles, "profiles", [AS_REGISTRY, AS_EXO_EKA]),
      {
        relPath: soft.relPath,
        frontmatter: {
          ...soft.frontmatter,
          exo__AssetSpace_dependsOnKind: `[[${DEPENDENCY_KIND_REFERENCE_UID}]]`,
        },
      },
      {
        relPath: `${MOUNT.profiles}/profiles/${PROFILE_CORE}.md`,
        frontmatter: {
          exo__Asset_uid: PROFILE_CORE,
          exo__Asset_label: "$$core-only",
          exo__Instance_class: [`[[${PROFILE_CLASS_UID}|exo__Profile]]`],
          exo__Profile_includes: [`[[${AS_EXO_EKA}]]`],
        },
      },
    ]);
    const mounted: Array<[string, string]> = [
      [MOUNT.exo, SRC.exo],
      [MOUNT.w3c, SRC.w3c],
      [MOUNT.registry, SRC.registry],
      [MOUNT.profiles, SRC.profiles],
      [softMount, softSrc],
    ];
    for (const [m] of mounted) {
      await fs.ensureDir(path.join(vaultRoot, m));
      await fs.writeFile(path.join(vaultRoot, m, ".mounted"), "placeholder\n");
    }
    await fs.writeFile(
      path.join(vaultRoot, ".gitmodules"),
      mounted.map(([p, u]) => `[submodule "${p}"]\n\tpath = ${p}\n\turl = ${u}\n`).join(""),
      "utf-8",
    );

    const realMount = new BootstrapAssetSpaceService();
    const pullSpy = jest
      .spyOn(realMount, "pullAssetSpace")
      .mockImplementation(async () => {
        throw new Error("a parks-only plan must not pull anything");
      });
    const factory = (_opts: unknown, vp: string): CliApplyProfileService =>
      new CliApplyProfileService({ vaultPath: vp, mount: realMount });
    const stdout: string[] = [];
    const result = await runApplyProfile(
      PROFILE_CORE,
      { vault: vaultRoot, yes: true, verbose: false },
      {
        confirmGate: approvingGate,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        applyServiceFactory: factory as any,
        out: (m) => stdout.push(m),
        err: () => {},
      },
    );

    expect(result.exitCode).toBe(ExitCodes.SUCCESS);
    expect(pullSpy).not.toHaveBeenCalled();
    // PRE-FIX: the early exit printed "Already in target mount-state … — no-op"
    // and the park never ran — the folder stayed mounted.
    expect(stdout.join("\n")).not.toContain("no-op");
    expect(stdout.join("\n")).toContain("1 parked");
    expect(existsSync(path.join(vaultRoot, softMount))).toBe(false);
    expect(
      existsSync(path.join(vaultRoot, PARKED_ROOT, "kitelev", "exoas-soft", ".mounted")),
    ).toBe(true);
    expect(readFileSync(path.join(vaultRoot, ".gitmodules"), "utf-8")).not.toContain(softMount);
    // Everything the target needs is untouched.
    expect(existsSync(path.join(vaultRoot, MOUNT.exo))).toBe(true);
    expect(existsSync(path.join(vaultRoot, MOUNT.w3c))).toBe(true);
  });

  it("resolver returns `engaged` (not `degraded`) with the full dependsOn closure as declaredOntologies", async () => {
    await makeRegistryVault();
    const { CliProfileResolver } = await import(
      "../../../src/services/CliProfileResolver.js"
    );
    const resolver = new CliProfileResolver({ vaultPath: vaultRoot });
    const outcome = await resolver.resolveFilter(PROFILE_EXODEV);
    expect(outcome.outcome).toBe("engaged");
    if (outcome.outcome !== "engaged") return; // narrow
    const declared = outcome.result.declaredOntologies;
    // Closure: leaf exodev → shared-private → public → exo → w3c.
    expect(declared.has(AS_EXODEV)).toBe(true);
    expect(declared.has(AS_SHARED_PRIVATE)).toBe(true);
    expect(declared.has(AS_PUBLIC)).toBe(true);
    expect(declared.has(AS_EXO_EKA)).toBe(true);
    expect(declared.has(AS_W3C)).toBe(true);
  });
});

describe("CLI — apply-profile removes an asset space only without unsent edits (RFC daa1988f Ч2)", () => {
  let vaultRoot: string;

  afterEach(async () => {
    if (vaultRoot) await fs.remove(vaultRoot);
  });

  async function setup(): Promise<string> {
    vaultRoot = await fs.mkdtemp(path.join(os.tmpdir(), "exocortex-cli-unsent-"));
    await makeFixtureVault(vaultRoot, true);
    return path.join(vaultRoot, MOUNT_TESTLIB);
  }

  // No axis reaches the real network: every request is recorded and answered here.
  const calls: string[] = [];
  let answer: (url: string) => Response = () => new Response("no network", { status: 500 });
  const spyFetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    return answer(url);
  };
  beforeEach(() => {
    calls.length = 0;
    answer = () => new Response("no network", { status: 500 });
  });
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const gitBlob = (text: string): string => {
    const b = Buffer.from(text, "utf-8");
    return createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest("hex");
  };
  /** The remote: commit sha → tree sha → { path: text }. */
  function remoteHolds(revs: Record<string, { tree: string; files: Record<string, string> }>): void {
    answer = (url) => {
      for (const [sha, rev] of Object.entries(revs)) {
        if (url.endsWith(`/git/commits/${sha}`)) return json({ sha, tree: { sha: rev.tree }, parents: [] });
        if (url.includes(`/git/trees/${rev.tree}`)) {
          return json({
            truncated: false,
            tree: Object.entries(rev.files).map(([p, t]) => ({ type: "blob", path: p, sha: gitBlob(t) })),
          });
        }
      }
      return new Response("not found", { status: 404 });
    };
  }

  async function narrow(deps: Record<string, unknown> = {}, opts: { offline?: boolean } = {}) {
    const stderr: string[] = [];
    const result = await runApplyProfile(
      PROFILE_MINIMAL,
      { vault: vaultRoot, yes: true, verbose: false, ...opts },
      {
        confirmGate: approvingGate,
        out: () => {},
        err: (m: string) => stderr.push(m),
        fetchImpl: spyFetch,
        env: { ...process.env, EXOCORTEX_STORE_ROOT: path.join(vaultRoot, ".no-store") },
        ...deps,
      },
    );
    return { ...result, errText: stderr.join("\n") };
  }

  const gitmodules = (): string => readFileSync(path.join(vaultRoot, ".gitmodules"), "utf-8");

  it("U1 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder with an edit that is not pushed is not removed, and nothing changes", async () => {
    const testlib = await setup();
    const before = gitmodules();
    writeFileSync(path.join(testlib, "note.md"), "---\nexo__Asset_uid: cccccccc-0000-0000-0000-000000000000\n---\nedited\n");
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("[apply-profile] Refused: remove-refused: kitelev/exoas-testlib holds 1 file(s) not on the remote: note.md (edited)");
    expect(existsSync(path.join(testlib, "note.md"))).toBe(true);
    expect(gitmodules()).toBe(before);
  });

  it("U2 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 an added file and a deleted file count as unsent edits and are both named", async () => {
    const testlib = await setup();
    writeFileSync(path.join(testlib, "new.md"), "# new\n");
    fs.removeSync(path.join(testlib, "note.md"));
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("holds 2 file(s) not on the remote: new.md (added), note.md (deleted)");
    expect(r.errText).toContain("a sync of the vault would DELETE note.md on the remote too");
    expect(existsSync(path.join(testlib, "new.md"))).toBe(true);
  });

  it("U3 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder equal to its base is removed as before", async () => {
    const testlib = await setup();
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(existsSync(testlib)).toBe(false);
    expect(gitmodules()).not.toContain(`"${MOUNT_TESTLIB}"`);
  });

  it("U4 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 without a watermark the stored revision of the mount base is the base", async () => {
    const testlib = await setup();
    // Drop the watermark of testlib: only the mount base and the store remain.
    fs.removeSync(path.join(vaultRoot, ".obsidian/plugins/exocortex/exosync-watermarks.local.json"));
    for (const m of [MOUNT_EXO, MOUNT_EXOCMD, MOUNT_SHARED]) await writeCleanWatermark(vaultRoot, m);
    expect(await nodeWatermarkStore(vaultRoot).get("kitelev/exoas-testlib#main")).toBeNull();
    const X = "4".repeat(40);
    await nodeMountBaseStore(vaultRoot).set("kitelev/exoas-testlib#main", X);
    const storeRoot = path.join(vaultRoot, ".store-for-test");
    const store = new AssetSpaceStore({ root: storeRoot, audience: "personal", fs: nodeStoreFs(), sha1: nodeStoreSha1, pid: process.pid });
    await store.putFiles(
      { host: "github.com", owner: "kitelev", repo: "exoas-testlib", sha: X },
      // A file outside the synced set the folder lacks is not an unsent delete.
      [...filesUnder(testlib), { path: ".github/ci.yml", content: new TextEncoder().encode("on: push\n") }],
      { treeId: "", complete: true, source: "archive" },
    );
    const factory = (_o: unknown, vp: string) =>
      new CliApplyProfileService({ vaultPath: vp, store, mount: new BootstrapAssetSpaceService({ fetchImpl: spyFetch }) });

    writeFileSync(path.join(testlib, "note.md"), "changed\n");
    const refused = await narrow({ applyServiceFactory: factory });
    expect(refused.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(refused.errText).toContain("note.md (edited)");

    writeFileSync(path.join(testlib, "note.md"), "---\nexo__Asset_uid: cccccccc-0000-0000-0000-000000000000\n---\n");
    const removed = await narrow({ applyServiceFactory: factory });
    expect(removed.exitCode).toBe(ExitCodes.SUCCESS);
    expect(existsSync(testlib)).toBe(false);
  });

  it("U5 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 no base refuses the removal", async () => {
    const testlib = await setup();
    fs.removeSync(path.join(vaultRoot, ".obsidian/plugins/exocortex/exosync-watermarks.local.json"));
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("kitelev/exoas-testlib — no watermark and no stored revision of its mount base");
    expect(existsSync(path.join(testlib, "note.md"))).toBe(true);
  });

  it("U6 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 files sync never sends refuse the removal and are named", async () => {
    const testlib = await setup();
    writeFileSync(path.join(testlib, "image.png"), "png");
    writeFileSync(path.join(testlib, "draft.local.md"), "# local\n");
    writeFileSync(path.join(testlib, "note.conflict.md"), "# conflict\n");
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain(
      "holds 3 file(s) not on the remote: draft.local.md (not-synced), image.png (not-synced), note.conflict.md (not-synced)",
    );
    expect(existsSync(path.join(testlib, "image.png"))).toBe(true);
    // The remote was asked for the base's tree and could not prove them.
    expect(calls).toEqual([`https://api.github.com/repos/kitelev/exoas-testlib/git/commits/${"a".repeat(40)}`]);
  });

  it("U8 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 operating-system litter does not block the removal", async () => {
    const testlib = await setup();
    writeFileSync(path.join(testlib, ".DS_Store"), "x");
    fs.ensureDirSync(path.join(testlib, "sub"));
    writeFileSync(path.join(testlib, "sub", "Thumbs.db"), "x");
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(existsSync(testlib)).toBe(false);
  });

  async function storeWith(
    revisions: Array<{
      sha: string;
      text: string;
      complete: boolean;
      files?: Array<{ path: string; content: Uint8Array }>;
    }>,
    where: { host?: string; owner?: string; repo?: string } = {},
  ): Promise<AssetSpaceStore> {
    const store = new AssetSpaceStore({
      root: path.join(vaultRoot, ".store-for-test"),
      audience: "personal",
      fs: nodeStoreFs(),
      sha1: nodeStoreSha1,
      pid: process.pid,
    });
    for (const r of revisions) {
      await store.putFiles(
        { host: where.host ?? "github.com", owner: where.owner ?? "kitelev", repo: where.repo ?? "exoas-testlib", sha: r.sha },
        r.files ?? [{ path: ".github/workflows/ci.yml", content: new TextEncoder().encode(r.text) }],
        { treeId: "", complete: r.complete, source: r.complete ? "archive" : "vault" },
      );
    }
    return store;
  }

  function withCi(testlib: string, text: string): void {
    const ci = path.join(testlib, ".github", "workflows", "ci.yml");
    fs.ensureDirSync(path.dirname(ci));
    writeFileSync(ci, text);
  }

  it("U9 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a file sync never sends is not lost when a complete stored revision holds it as it is; the remote is not asked", async () => {
    const testlib = await setup();
    withCi(testlib, "on: push\n");
    const store = await storeWith([{ sha: "5".repeat(40), text: "on: push\n", complete: true }]);
    const removed = await narrow({
      applyServiceFactory: (_o: unknown, vp: string) =>
        new CliApplyProfileService({ vaultPath: vp, store, mount: new BootstrapAssetSpaceService({ fetchImpl: spyFetch }) }),
    });
    expect(removed.exitCode).toBe(ExitCodes.SUCCESS);
    expect(existsSync(testlib)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("U9b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a revision stored from a vault folder (not complete) proves nothing", async () => {
    const testlib = await setup();
    withCi(testlib, "on: pull_request\n");
    const store = await storeWith([
      { sha: "5".repeat(40), text: "on: push\n", complete: true },
      { sha: "6".repeat(40), text: "on: pull_request\n", complete: false },
    ]);
    const refused = await narrow({
      applyServiceFactory: (_o: unknown, vp: string) =>
        new CliApplyProfileService({ vaultPath: vp, store, mount: new BootstrapAssetSpaceService({ fetchImpl: spyFetch }) }),
    });
    expect(refused.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(refused.errText).toContain("holds 1 file(s) not on the remote: .github/workflows/ci.yml (not-synced)");
    expect(existsSync(testlib)).toBe(true);
  });

  const W = "a".repeat(40); // the commit the fixture's watermark records

  async function withTarballFiles(testlib: string, license = "MIT\n"): Promise<void> {
    const ci = path.join(testlib, ".github", "workflows", "ci.yml");
    fs.ensureDirSync(path.dirname(ci));
    writeFileSync(ci, "on: push\n");
    writeFileSync(path.join(testlib, "LICENSE"), license);
  }

  it("U10 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 outside the store the remote tree of the base proves untouched files sync never sends", async () => {
    const testlib = await setup();
    await withTarballFiles(testlib);
    remoteHolds({ [W]: { tree: "1".repeat(40), files: { ".github/workflows/ci.yml": "on: push\n", LICENSE: "MIT\n" } } });
    const r = await narrow();
    expect(r.errText).not.toContain("Refused");
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(existsSync(testlib)).toBe(false);
    // Paths and blob shas only: the commit, then its tree — no archive, no blob.
    expect(calls.map((u) => u.replace(/^https:\/\/api\.github\.com\/repos\/kitelev\/exoas-testlib/, ""))).toEqual([
      `/git/commits/${W}`,
      `/git/trees/${"1".repeat(40)}?recursive=1`,
    ]);
  });

  it("U11 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a changed LICENSE is not on the remote and refuses the removal", async () => {
    const testlib = await setup();
    await withTarballFiles(testlib, "changed\n");
    remoteHolds({ [W]: { tree: "1".repeat(40), files: { ".github/workflows/ci.yml": "on: push\n", LICENSE: "MIT\n" } } });
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("holds 1 file(s) not on the remote: LICENSE (not-synced)");
    expect(existsSync(path.join(testlib, "LICENSE"))).toBe(true);
  });

  it("U12 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a failed tree request proves nothing and refuses the removal", async () => {
    const testlib = await setup();
    await withTarballFiles(testlib);
    remoteHolds({ [W]: { tree: "1".repeat(40), files: {} } });
    const ok = answer;
    answer = (url) => (url.includes("/git/trees/") ? new Response("boom", { status: 502 }) : ok(url));
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("the remote tree of aaaaaaaaaaaa could not be read");
    expect(r.errText).toContain("LICENSE (not-synced)");
    expect(existsSync(testlib)).toBe(true);
  });

  it("U12b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a listing the remote truncated proves nothing and refuses the removal", async () => {
    const testlib = await setup();
    await withTarballFiles(testlib);
    remoteHolds({ [W]: { tree: "1".repeat(40), files: {} } });
    const ok = answer;
    answer = (url) =>
      url.includes("/git/trees/")
        ? json({
            truncated: true,
            tree: [
              { type: "blob", path: ".github/workflows/ci.yml", sha: gitBlob("on: push\n") },
              { type: "blob", path: "LICENSE", sha: gitBlob("MIT\n") },
            ],
          })
        : ok(url);
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("could not be read");
    expect(r.errText).toContain("truncated");
    expect(existsSync(testlib)).toBe(true);
  });

  it("U13 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 offline, a file the store does not prove refuses the removal with the store fetch hint and no request", async () => {
    const testlib = await setup();
    await withTarballFiles(testlib);
    remoteHolds({ [W]: { tree: "1".repeat(40), files: { ".github/workflows/ci.yml": "on: push\n", LICENSE: "MIT\n" } } });
    const r = await narrow({}, { offline: true });
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("holds 2 file(s) not on the remote: .github/workflows/ci.yml (not-synced), LICENSE (not-synced)");
    expect(r.errText).toContain(`\`exocortex-cli store fetch kitelev/exoas-testlib --vault ${vaultRoot}\``);
    expect(calls).toEqual([]);
    expect(existsSync(testlib)).toBe(true);
  });

  it("U14 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a file the upstream changed after the mount is proven by the tree of the mount base", async () => {
    const testlib = await setup();
    await withTarballFiles(testlib); // LICENSE as mounted at M
    const M = "b".repeat(40);
    await nodeMountBaseStore(vaultRoot).set("kitelev/exoas-testlib#main", M);
    remoteHolds({
      [W]: { tree: "1".repeat(40), files: { ".github/workflows/ci.yml": "on: push\n", LICENSE: "MIT 2027\n" } },
      [M]: { tree: "2".repeat(40), files: { ".github/workflows/ci.yml": "on: push\n", LICENSE: "MIT\n" } },
    });
    const r = await narrow();
    expect(r.errText).not.toContain("Refused");
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(existsSync(testlib)).toBe(false);
    expect(calls.map((u) => u.replace(/^.*\/exoas-testlib/, ""))).toEqual([
      `/git/commits/${W}`,
      `/git/trees/${"1".repeat(40)}?recursive=1`,
      `/git/commits/${M}`,
      `/git/trees/${"2".repeat(40)}?recursive=1`,
    ]);
  });

  it("U14b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 an abbreviated mount base the remote cannot resolve to one commit refuses the removal", async () => {
    const testlib = await setup();
    await withTarballFiles(testlib);
    await nodeMountBaseStore(vaultRoot).set("kitelev/exoas-testlib#main", "bbbbbbb");
    remoteHolds({ [W]: { tree: "1".repeat(40), files: { ".github/workflows/ci.yml": "on: push\n", LICENSE: "MIT 2027\n" } } });
    const ok = answer;
    answer = (url) =>
      url.endsWith("/commits/bbbbbbb") ? json({ message: "No commit found for SHA: bbbbbbb" }, 422) : ok(url);
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("the remote tree of bbbbbbb could not be read");
    expect(r.errText).toContain("LICENSE (not-synced)");
    expect(calls.some((u) => u.endsWith("/repos/kitelev/exoas-testlib/commits/bbbbbbb"))).toBe(true);
    expect(existsSync(testlib)).toBe(true);
  });

  it("U14c @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 an abbreviated mount base resolved to a commit it is not a prefix of refuses the removal", async () => {
    const testlib = await setup();
    await withTarballFiles(testlib);
    await nodeMountBaseStore(vaultRoot).set("kitelev/exoas-testlib#main", "bbbbbbb");
    remoteHolds({
      [W]: { tree: "1".repeat(40), files: { ".github/workflows/ci.yml": "on: push\n", LICENSE: "MIT 2027\n" } },
      ["c".repeat(40)]: { tree: "3".repeat(40), files: { ".github/workflows/ci.yml": "on: push\n", LICENSE: "MIT\n" } },
    });
    const ok = answer;
    answer = (url) => (url.endsWith("/commits/bbbbbbb") ? json({ sha: "c".repeat(40) }) : ok(url));
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("does not resolve to one commit");
    expect(existsSync(testlib)).toBe(true);
  });

  it("U15 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a file edited after the first check keeps the folder and stops the switch", async () => {
    const testlib = await setup();
    class EditAfterCheck extends CliApplyProfileService {
      override async preflight(diff: Parameters<CliApplyProfileService["preflight"]>[0]): Promise<void> {
        await super.preflight(diff);
        writeFileSync(path.join(testlib, "note.md"), "edited after the check\n");
      }
    }
    const before = gitmodules();
    const r = await narrow({
      applyServiceFactory: (_o: unknown, vp: string) =>
        new EditAfterCheck({ vaultPath: vp, mount: new BootstrapAssetSpaceService({ fetchImpl: spyFetch }) }),
    });
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain(
      "[apply-profile] Stopped: kitelev/exoas-testlib holds 1 file(s) not on the remote since the first check: note.md (edited); it was not removed, and nothing after it ran; run the switch again once the files are on the remote (already removed: none)",
    );
    // The recheck BEFORE the move found it: the folder never left its place.
    expect(r.errText).not.toContain("moved back");
    expect(existsSync(path.join(vaultRoot, REMOVING_ROOT))).toBe(false);
    expect(readFileSync(path.join(testlib, "note.md"), "utf-8")).toBe("edited after the check\n");
    expect(gitmodules()).toBe(before);
    expect(calls).toEqual([]);
  });

  const GITLAB_UID = "dddddddd-0000-4000-8000-00000000d001";
  const GITLAB_SRC = "https://gitlab.example.org/team/notes";
  const MOUNT_GITLAB = "assetspaces/team/notes";

  /** A mounted GitLab asset space that leaves with the narrower profile. */
  async function withGitLabSpace(extra: Record<string, string> = {}): Promise<string> {
    await writeAssets(vaultRoot, [
      { relPath: `assetspaces/_registry/${GITLAB_UID}.md`, frontmatter: asDescriptor(GITLAB_UID, GITLAB_SRC) },
    ]);
    const dir = path.join(vaultRoot, MOUNT_GITLAB);
    fs.ensureDirSync(dir);
    writeFileSync(path.join(dir, "note.md"), "# gitlab\n");
    await writeCleanWatermark(vaultRoot, MOUNT_GITLAB);
    const wmStore = nodeWatermarkStore(vaultRoot);
    const wm = await wmStore.get("team/notes#main");
    await wmStore.set("team/notes#main", { ...wm!, host: "gitlab.example.org" });
    for (const [p, t] of Object.entries(extra)) writeFileSync(path.join(dir, p), t);
    fs.appendFileSync(
      path.join(vaultRoot, ".gitmodules"),
      `[submodule "${MOUNT_GITLAB}"]\n\tpath = ${MOUNT_GITLAB}\n\turl = ${GITLAB_SRC}\n`,
    );
    return dir;
  }

  const service = (mount: BootstrapAssetSpaceService, store?: AssetSpaceStore) => (_o: unknown, vp: string) =>
    new CliApplyProfileService({ vaultPath: vp, mount, ...(store ? { store } : {}) });

  it("U17 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 an interrupted delete leaves the checked copy outside the sync and the loader, and the next run removes it", async () => {
    const testlib = await setup();
    class KilledDuringDelete extends BootstrapAssetSpaceService {
      protected override removeTree(): void {
        throw new Error("killed during the delete");
      }
    }
    const first = await narrow({ applyServiceFactory: service(new KilledDuringDelete({ fetchImpl: spyFetch })) });
    expect(first.exitCode).not.toBe(ExitCodes.SUCCESS);
    expect(existsSync(testlib)).toBe(false);
    const removing = path.join(vaultRoot, REMOVING_ROOT, "kitelev");
    const left = fs.readdirSync(removing);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(/^exoas-testlib\.checked-/);
    expect(gitmodules()).not.toContain(`"${MOUNT_TESTLIB}"`);
    // Neither the sync nor the vault loader sees the copy.
    expect(collectVaultSpecs(vaultRoot).specs.some((x) => x.localPath.startsWith(".exocortex"))).toBe(false);
    expect(new FileSystemVaultAdapter(vaultRoot).getAllFiles().some((f) => f.path.startsWith(".exocortex"))).toBe(false);

    const second = await narrow();
    expect(second.errText).toContain(
      `[apply-profile] removed the rest of an interrupted removal: ${REMOVING_ROOT}/kitelev/${left[0]}`,
    );
    // LOW r3 (c) of PR #4772 — the emptied `.exocortex/removing` goes too,
    // so the next run has nothing to sweep (and takes no lock for it).
    expect(existsSync(removing)).toBe(false);
    expect(existsSync(path.join(vaultRoot, REMOVING_ROOT))).toBe(false);
    expect(second.exitCode).toBe(ExitCodes.SUCCESS);
  });

  it("U32 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a sweep that throws is named and the switch still runs (LOW r3 (d) of PR #4772)", async () => {
    const testlib = await setup();
    class SweepThrows extends BootstrapAssetSpaceService {
      override sweepRemovals(): string[] {
        throw new Error("permission denied on .exocortex/removing");
      }
    }
    // The sweep runs only when the folder is there.
    fs.ensureDirSync(path.join(vaultRoot, REMOVING_ROOT, "kitelev"));
    const r = await narrow({ applyServiceFactory: service(new SweepThrows({ fetchImpl: spyFetch })) });
    expect(r.errText).toContain(
      "[apply-profile] could not sweep .exocortex/removing/: permission denied on .exocortex/removing",
    );
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(existsSync(testlib)).toBe(false);
  });

  it("U18 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a copy moved before its last check is kept and named, never deleted", async () => {
    const testlib = await setup();
    class KilledAfterMove extends BootstrapAssetSpaceService {
      override stageRemoval(vp: string, sp: string): string | null {
        super.stageRemoval(vp, sp);
        throw new Error("killed after the move");
      }
    }
    await narrow({ applyServiceFactory: service(new KilledAfterMove({ fetchImpl: spyFetch })) });
    expect(existsSync(testlib)).toBe(false);
    const removing = path.join(vaultRoot, REMOVING_ROOT, "kitelev");
    const [left] = fs.readdirSync(removing);
    expect(left).toMatch(/^exoas-testlib\.pending-/);
    const second = await narrow();
    expect(second.errText).toContain(
      `[apply-profile] an interrupted removal left ${REMOVING_ROOT}/kitelev/${left} unchecked — it was moved there before its last check; move it back to assetspaces/kitelev/exoas-testlib or delete it by hand`,
    );
    expect(existsSync(path.join(removing, left, "note.md"))).toBe(true);
  });

  it("U19 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a file not on the remote found in the moved copy moves the folder back and stops", async () => {
    const testlib = await setup();
    class WriterAfterMove extends BootstrapAssetSpaceService {
      override stageRemoval(vp: string, sp: string): string | null {
        const rel = super.stageRemoval(vp, sp);
        if (rel !== null) writeFileSync(path.join(vp, rel, "note.md"), "written into the moved copy\n");
        return rel;
      }
    }
    const before = gitmodules();
    const r = await narrow({ applyServiceFactory: service(new WriterAfterMove({ fetchImpl: spyFetch })) });
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain(
      "[apply-profile] Stopped: kitelev/exoas-testlib holds 1 file(s) not on the remote since the first check: note.md (edited); the folder was moved back; nothing after it ran; run the switch again once the files are on the remote (already removed: none)",
    );
    expect(readFileSync(path.join(testlib, "note.md"), "utf-8")).toBe("written into the moved copy\n");
    expect(fs.readdirSync(path.join(vaultRoot, REMOVING_ROOT, "kitelev"))).toEqual([]);
    expect(gitmodules()).toBe(before);
  });

  it("U19b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder that appeared at the mount path is never overwritten: both are kept and named", async () => {
    const testlib = await setup();
    class NewFolderAfterMove extends BootstrapAssetSpaceService {
      override stageRemoval(vp: string, sp: string): string | null {
        const rel = super.stageRemoval(vp, sp);
        if (rel !== null) {
          writeFileSync(path.join(vp, rel, "note.md"), "written into the moved copy\n");
          fs.ensureDirSync(path.join(vp, sp));
          writeFileSync(path.join(vp, sp, "fresh.md"), "# fresh\n");
        }
        return rel;
      }
    }
    const r = await narrow({ applyServiceFactory: service(new NewFolderAfterMove({ fetchImpl: spyFetch })) });
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain(
      `a new folder appeared at ${MOUNT_TESTLIB} while its copy at ${REMOVING_ROOT}/kitelev/exoas-testlib.pending-`,
    );
    // LOW r3 (a) of PR #4772 — no "it was not removed … once the files are on
    // the remote" here: the folder was moved and a new one took its path.
    expect(r.errText).toContain("; nothing after it ran (already removed: none)");
    expect(r.errText).not.toContain("it was not removed");
    expect(readFileSync(path.join(testlib, "fresh.md"), "utf-8")).toBe("# fresh\n");
    const [left] = fs.readdirSync(path.join(vaultRoot, REMOVING_ROOT, "kitelev"));
    expect(readFileSync(path.join(vaultRoot, REMOVING_ROOT, "kitelev", left, "note.md"), "utf-8")).toBe(
      "written into the moved copy\n",
    );
  });

  it("U20 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a GitLab asset space equal to its watermark is removed with no request", async () => {
    await setup();
    const notes = await withGitLabSpace();
    const r = await narrow();
    expect(r.errText).not.toContain("Refused");
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(existsSync(notes)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("U20b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 on GitLab a file sync never sends is refused with the honest reason and no request (no GitHub token leaves for it)", async () => {
    await setup();
    const notes = await withGitLabSpace({ LICENSE: "MIT\n" });
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("remove-refused: team/notes holds 1 file(s) not on the remote: LICENSE (not-synced)");
    expect(r.errText).toContain("on gitlab.example.org only a complete stored revision shows such a file is on the remote");
    expect(r.errText).toContain(`store fetch https://gitlab.example.org/team/notes --platform gitlab --vault ${vaultRoot}`);
    expect(calls).toEqual([]);
    expect(existsSync(notes)).toBe(true);
  });

  it("U21 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a watermark of another host is not the base", async () => {
    const testlib = await setup();
    const wmStore = nodeWatermarkStore(vaultRoot);
    const wm = await wmStore.get("kitelev/exoas-testlib#main");
    await wmStore.set("kitelev/exoas-testlib#main", { ...wm!, host: "gitlab.example.org" });
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("kitelev/exoas-testlib — no watermark and no stored revision of its mount base");
    expect(existsSync(testlib)).toBe(true);
  });

  it("U22 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 in a file space every file is synced and compared with the watermark", async () => {
    const testlib = await setup();
    writeFileSync(path.join(testlib, "image.png"), "png v1");
    const wmStore = nodeWatermarkStore(vaultRoot);
    const wm = await wmStore.get("kitelev/exoas-testlib#main");
    await wmStore.set("kitelev/exoas-testlib#main", {
      ...wm!,
      spaceKind: "file",
      files: [...wm!.files, { path: "image.png", blobSha: gitBlob("png v1") }],
    });
    writeFileSync(path.join(testlib, "image.png"), "png v2");
    const refused = await narrow();
    expect(refused.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(refused.errText).toContain("holds 1 file(s) not on the remote: image.png (edited)");
    writeFileSync(path.join(testlib, "image.png"), "png v1");
    const removed = await narrow();
    expect(removed.exitCode).toBe(ExitCodes.SUCCESS);
    expect(existsSync(testlib)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("U23 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a stored revision of another repository proves nothing", async () => {
    const testlib = await setup();
    withCi(testlib, "on: push\n");
    const store = await storeWith([{ sha: "5".repeat(40), text: "on: push\n", complete: true }], { owner: "someone" });
    const r = await narrow({ applyServiceFactory: service(new BootstrapAssetSpaceService({ fetchImpl: spyFetch }), store) });
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain(".github/workflows/ci.yml (not-synced)");
  });

  it("U23b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a stored revision of the same repository on another host proves nothing", async () => {
    const testlib = await setup();
    withCi(testlib, "on: push\n");
    const store = await storeWith([{ sha: "5".repeat(40), text: "on: push\n", complete: true }], {
      host: "gitlab.example.org",
    });
    const r = await narrow({ applyServiceFactory: service(new BootstrapAssetSpaceService({ fetchImpl: spyFetch }), store) });
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain(".github/workflows/ci.yml (not-synced)");
  });

  it("U24 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a directory that cannot be read is never proven", async () => {
    const testlib = await setup();
    const sub = path.join(testlib, "sub");
    fs.ensureDirSync(sub);
    writeFileSync(path.join(sub, "inner.md"), "# inner\n");
    chmodSync(sub, 0o000);
    try {
      const r = await narrow();
      if (process.getuid?.() !== 0) {
        expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
        expect(r.errText).toContain("sub (unreadable)");
        expect(existsSync(testlib)).toBe(true);
      }
    } finally {
      chmodSync(sub, 0o700);
    }
  });

  async function withoutWatermarkOfTestlib(): Promise<void> {
    fs.removeSync(path.join(vaultRoot, ".obsidian/plugins/exocortex/exosync-watermarks.local.json"));
    for (const m of [MOUNT_EXO, MOUNT_EXOCMD, MOUNT_SHARED]) await writeCleanWatermark(vaultRoot, m);
  }

  it("U25 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a mount base prefix that names two stored revisions is no base", async () => {
    const testlib = await setup();
    await withoutWatermarkOfTestlib();
    await nodeMountBaseStore(vaultRoot).set("kitelev/exoas-testlib#main", "5555555");
    const store = await storeWith([
      { sha: `5555555${"a".repeat(33)}`, text: "on: push\n", complete: true, files: filesUnder(testlib) },
      { sha: `5555555${"b".repeat(33)}`, text: "on: push\n", complete: true, files: filesUnder(testlib) },
    ]);
    const r = await narrow({ applyServiceFactory: service(new BootstrapAssetSpaceService({ fetchImpl: spyFetch }), store) });
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("no watermark and no stored revision of its mount base");
    expect(existsSync(testlib)).toBe(true);
  });

  it("U25b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a mount base shorter than seven characters is no base", async () => {
    const testlib = await setup();
    await withoutWatermarkOfTestlib();
    await nodeMountBaseStore(vaultRoot).set("kitelev/exoas-testlib#main", "55555");
    const store = await storeWith([
      { sha: `55555${"a".repeat(35)}`, text: "on: push\n", complete: true, files: filesUnder(testlib) },
    ]);
    const r = await narrow({ applyServiceFactory: service(new BootstrapAssetSpaceService({ fetchImpl: spyFetch }), store) });
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("no watermark and no stored revision of its mount base");
  });

  it("U26 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder gone before its removal holds nothing to lose: the stanza is stripped", async () => {
    const testlib = await setup();
    class GoneAfterCheck extends CliApplyProfileService {
      override async preflight(diff: Parameters<CliApplyProfileService["preflight"]>[0]): Promise<void> {
        await super.preflight(diff);
        fs.removeSync(testlib);
      }
    }
    const r = await narrow({
      applyServiceFactory: (_o: unknown, vp: string) =>
        new GoneAfterCheck({ vaultPath: vp, mount: new BootstrapAssetSpaceService({ fetchImpl: spyFetch }) }),
    });
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(gitmodules()).not.toContain(`"${MOUNT_TESTLIB}"`);
  });

  it("U15b @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 after a stop no later removal runs", async () => {
    const testlib = await setup();
    const notes = await withGitLabSpace();
    const later: string[] = [];
    class Recorder extends BootstrapAssetSpaceService {
      override parkAssetSpace(_vp: string, sp: string): void {
        later.push(`park ${sp}`);
      }
      override async pullAssetSpace(url: string): ReturnType<BootstrapAssetSpaceService["pullAssetSpace"]> {
        later.push(`mount ${url}`);
        throw new Error("no mount may run after a stop");
      }
    }
    class EditFirstAfterCheck extends CliApplyProfileService {
      override async preflight(diff: Parameters<CliApplyProfileService["preflight"]>[0]): Promise<void> {
        await super.preflight(diff);
        const first = diff.toDestroy[0].folderName;
        writeFileSync(path.join(vaultRoot, first, "note.md"), "edited after the check\n");
      }
      // The plan also parks and mounts one asset space each: neither may run.
      override async execute(diff: Parameters<CliApplyProfileService["execute"]>[0]) {
        return super.execute({
          ...diff,
          toPark: [{ asUid: "p", folderName: "assetspaces/kitelev/exoas-parked", label: "parked", files: [] }],
          toMaterialize: [
            {
              asUid: "m",
              folderName: "assetspaces/kitelev/exoas-arriving",
              httpsUrl: "https://github.com/kitelev/exoas-arriving",
              label: "arriving",
              source: "pull",
            },
          ],
        });
      }
    }
    const r = await narrow({
      applyServiceFactory: (_o: unknown, vp: string) =>
        new EditFirstAfterCheck({ vaultPath: vp, mount: new Recorder({ fetchImpl: spyFetch }) }),
    });
    expect(later).toEqual([]);
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("[apply-profile] Stopped:");
    expect(r.errText).toContain("already removed: none");
    // Both folders and both stanzas are still in place.
    expect(existsSync(testlib)).toBe(true);
    expect(existsSync(notes)).toBe(true);
    expect(gitmodules()).toContain(`"${MOUNT_TESTLIB}"`);
    expect(gitmodules()).toContain(`"${MOUNT_GITLAB}"`);
  });

  it("U27 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 only the tail of a moved copy's name is read: a repository named with the state words is classified and marked by its tail", async () => {
    await setup();
    const removing = path.join(vaultRoot, REMOVING_ROOT, "kitelev");
    // A copy moved before its check, of a repository whose name holds `.checked-`.
    const pending = "x.checked-1-2.pending-999999999-1";
    fs.ensureDirSync(path.join(removing, pending));
    writeFileSync(path.join(removing, pending, "note.md"), "kept\n");
    const notes = new BootstrapAssetSpaceService({ fetchImpl: spyFetch }).sweepRemovals(vaultRoot);
    expect(notes).toEqual([
      `an interrupted removal left ${REMOVING_ROOT}/kitelev/${pending} unchecked — it was moved there before its last check; move it back to assetspaces/kitelev/x.checked-1-2 or delete it by hand`,
    ]);
    expect(readFileSync(path.join(removing, pending, "note.md"), "utf-8")).toBe("kept\n");
    // A repository whose name holds `.pending-`: the checked mark replaces the tail only.
    class KeepTree extends BootstrapAssetSpaceService {
      protected override removeTree(): void {}
    }
    const staged = `${REMOVING_ROOT}/kitelev/y.pending-3-4.pending-${process.pid}-5`;
    fs.ensureDirSync(path.join(vaultRoot, staged));
    new KeepTree({ fetchImpl: spyFetch }).finishRemoval(vaultRoot, "assetspaces/kitelev/y.pending-3-4", staged);
    expect(fs.readdirSync(removing).sort()).toEqual([pending, `y.pending-3-4.checked-${process.pid}-5`].sort());
  });

  it("U28 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a copy the sweep cannot delete is named and the switch goes on; a copy of a removal still running is left alone", async () => {
    const testlib = await setup();
    const removing = path.join(vaultRoot, REMOVING_ROOT, "kitelev");
    const stuck = "exoas-old.checked-999999999-1";
    const running = "exoas-busy.pending-424242-1";
    fs.ensureDirSync(path.join(removing, stuck));
    fs.ensureDirSync(path.join(removing, running));
    class Sweeper extends BootstrapAssetSpaceService {
      protected override removeTree(abs: string): void {
        if (abs.endsWith(stuck)) throw new Error("EACCES: permission denied");
        super.removeTree(abs);
      }
      protected override isRemoverAlive(pid: number): boolean {
        return pid === 424242;
      }
    }
    const r = await narrow({ applyServiceFactory: service(new Sweeper({ fetchImpl: spyFetch })) });
    expect(r.errText).toContain(
      `[apply-profile] could not remove the rest of an interrupted removal ${REMOVING_ROOT}/kitelev/${stuck} (EACCES: permission denied)`,
    );
    expect(r.errText).toContain(
      `[apply-profile] ${REMOVING_ROOT}/kitelev/${running} belongs to a removal still running (process 424242); it is left as it is`,
    );
    expect(r.errText).not.toContain(`left ${REMOVING_ROOT}/kitelev/${running} unchecked`);
    expect(existsSync(path.join(removing, running))).toBe(true);
    expect(r.exitCode).toBe(ExitCodes.SUCCESS);
    expect(existsSync(testlib)).toBe(false);
  });

  it("U29 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a folder that appears at the mount path after the moved copy passed its check stops the removal: the copy is kept and a sync is warned against", async () => {
    const testlib = await setup();
    class NewFolderBeforeFinish extends BootstrapAssetSpaceService {
      override stageRemoval(vp: string, sp: string): string | null {
        const rel = super.stageRemoval(vp, sp);
        if (rel !== null) {
          fs.ensureDirSync(path.join(vp, sp));
          writeFileSync(path.join(vp, sp, "fresh.md"), "# fresh\n");
        }
        return rel;
      }
    }
    const before = gitmodules();
    const r = await narrow({ applyServiceFactory: service(new NewFolderBeforeFinish({ fetchImpl: spyFetch })) });
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain(`a new folder appeared at ${MOUNT_TESTLIB} while its copy at ${REMOVING_ROOT}/kitelev/exoas-testlib.pending-`);
    expect(r.errText).toContain(
      "do not sync the vault until this is resolved by hand: a sync would delete on the remote every file the new folder lacks",
    );
    expect(readFileSync(path.join(testlib, "fresh.md"), "utf-8")).toBe("# fresh\n");
    const [left] = fs.readdirSync(path.join(vaultRoot, REMOVING_ROOT, "kitelev"));
    expect(left).toMatch(/^exoas-testlib\.pending-/);
    expect(existsSync(path.join(vaultRoot, REMOVING_ROOT, "kitelev", left, "note.md"))).toBe(true);
    expect(gitmodules()).toBe(before);
  });

  it("U30 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a vault lock another live process holds refuses the removal before the first move", async () => {
    const testlib = await setup();
    const lockFile = path.join(vaultRoot, ".exocortex", "exosync.lock");
    fs.ensureDirSync(path.dirname(lockFile));
    writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, purpose: "exosync sync", since: new Date().toISOString() }));
    const before = gitmodules();
    const r = await narrow({
      applyServiceFactory: (_o: unknown, vp: string) =>
        new CliApplyProfileService({
          vaultPath: vp,
          mount: new BootstrapAssetSpaceService({ fetchImpl: spyFetch }),
          lock: { waitMs: 200, pollMs: 20 },
        }),
    });
    expect(r.exitCode).not.toBe(ExitCodes.SUCCESS);
    expect(r.errText).toContain("[apply-profile] Refused:");
    expect(r.errText).toContain("remove-refused:");
    expect(readFileSync(path.join(testlib, "note.md"), "utf-8")).toBeDefined();
    expect(existsSync(path.join(vaultRoot, REMOVING_ROOT))).toBe(false);
    expect(gitmodules()).toBe(before);
  });

  it("U31 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a stored revision of another repository of the same owner proves nothing", async () => {
    const testlib = await setup();
    withCi(testlib, "on: push\n");
    const store = await storeWith([{ sha: "5".repeat(40), text: "on: push\n", complete: true }], { repo: "exoas-other" });
    const r = await narrow({ applyServiceFactory: service(new BootstrapAssetSpaceService({ fetchImpl: spyFetch }), store) });
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain(".github/workflows/ci.yml (not-synced)");
  });

  it("U16 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a symbolic link and a file that cannot be read are never proven", async () => {
    const testlib = await setup();
    symlinkSync("note.md", path.join(testlib, "link.md"));
    const locked = path.join(testlib, "locked.bin");
    writeFileSync(locked, "x");
    chmodSync(locked, 0o000);
    try {
      const r = await narrow();
      expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
      // As root a mode-000 file is still readable: then only the link is unproven.
      expect(r.errText).toContain(
        process.getuid?.() === 0
          ? "link.md (unreadable)"
          : "holds 2 file(s) not on the remote: link.md (unreadable), locked.bin (unreadable)",
      );
      expect(existsSync(testlib)).toBe(true);
    } finally {
      chmodSync(locked, 0o600);
    }
  });

  it("U7 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 more than five unsent edits name five paths and count the rest", async () => {
    const testlib = await setup();
    for (let i = 0; i < 7; i++) writeFileSync(path.join(testlib, `n${i}.md`), `# ${i}\n`);
    const r = await narrow();
    expect(r.exitCode).toBe(ExitCodes.OPERATION_FAILED);
    expect(r.errText).toContain("holds 7 file(s) not on the remote: n0.md (added), n1.md (added), n2.md (added), n3.md (added), n4.md (added) and 2 more");
  });
});
