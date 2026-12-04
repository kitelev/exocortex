import { createServer, type Server } from "http";
import { execFileSync, spawn } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";

/**
 * A high advisory on code bundled into the published CLI fails the `npm-audit-exocortex` job — revert-verify
 * binding for `scripts/check-bundled-audit.mjs` (RFC f4218cfc stage 2, req
 * 4eaceacd-c639-47d5-b11d-d90dfb5e43a7).
 *
 * After stage 1 the packages esbuild copies into `packages/cli/dist/index.js` are declared as
 * devDependencies, so npm marks their lockfile nodes `dev: true` and the gate
 * `npm audit --omit=dev --audit-level=high` stops seeing them (axis B8 MEASURES that gap rather
 * than asserting it). The script re-judges exactly the bundled nodes, read from
 * `dist/bundled-packages.json`, at high and above.
 *
 * Driven as a process, like the Dependabot ratchet's axes: the tree is a throw-away directory with
 * a root `package.json` + `package-lock.json` (the lock `npm ci` installs from — the stage-2 input
 * the orchestrator pinned), and the advisory endpoint is a local stub (`npm_config_registry`). NOT
 * stood in for: the `npm audit` invocation and its range matching — B2 proves the stub's
 * `vulnerable_versions` is honoured by real npm, i.e. a known vulnerable version of a bundled
 * package goes red and the patched one does not.
 */
const repoRoot = path.resolve(__dirname, "../../../../..");
const script = path.join(repoRoot, "scripts/check-bundled-audit.mjs");
const ratchet = path.join(repoRoot, "scripts/check-dependabot-alert-baseline.mjs");

type Advisory = { severity: string; range: string };

describe("check-bundled-audit.mjs — bundled CLI packages stay under the audit job's high bar (RFC f4218cfc)", () => {
  let server: Server;
  let port = 0;
  let advisories: Record<string, Advisory | Advisory[]> = {};
  let killConnections = false;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.method === "POST") {
        if (killConnections) {
          req.socket.destroy();
          return;
        }
        const body: Record<string, unknown[]> = {};
        let id = 0;
        for (const [name, advs] of Object.entries(advisories)) {
          body[name] = (Array.isArray(advs) ? advs : [advs]).map((adv) => {
            id += 1;
            return {
              id,
              url: `https://github.com/advisories/GHSA-q2hr-2g5m-vw${String(id).padStart(2, "0")}`,
              title: `stub ${adv.severity} advisory for ${name}`,
              severity: adv.severity,
              vulnerable_versions: adv.range,
              cwe: ["CWE-400"],
              cvss: { score: 7.5, vectorString: null },
            };
          });
        }
        const payload = JSON.stringify(body);
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        port = (server.address() as { port: number }).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    advisories = {};
    killConnections = false;
  });

  /**
   * A root package with `ora` (bundled — dev, as after stage 1) and `left-pad` (not bundled,
   * also dev). `bundled` is the content of dist/bundled-packages.json; null writes no file.
   */
  function makeTree(
    oraVersion: string,
    bundled: unknown = undefined,
    nestedOra: string | null = null,
  ): { dir: string; bundledPath: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "bundled-audit-fx-"));
    const deps: Record<string, string> = { ora: oraVersion, "left-pad": "1.3.0" };
    if (nestedOra) deps["old-spinner"] = "1.0.0";
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "fx-root", version: "1.0.0", private: true, devDependencies: deps }, null, 2) + "\n",
    );
    const packages: Record<string, unknown> = {
      "": { name: "fx-root", version: "1.0.0", devDependencies: deps },
    };
    for (const [name, version] of Object.entries(deps)) {
      packages[`node_modules/${name}`] = {
        version,
        resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
        dev: true,
        license: "MIT",
      };
    }
    if (nestedOra) {
      // A second, NOT bundled copy of the same name, required by another package.
      (packages["node_modules/old-spinner"] as Record<string, unknown>).dependencies = { ora: nestedOra };
      packages["node_modules/old-spinner/node_modules/ora"] = {
        version: nestedOra,
        resolved: `https://registry.npmjs.org/ora/-/ora-${nestedOra}.tgz`,
        dev: true,
        license: "MIT",
      };
    }
    writeFileSync(
      path.join(dir, "package-lock.json"),
      JSON.stringify({ name: "fx-root", version: "1.0.0", lockfileVersion: 3, requires: true, packages }, null, 2) + "\n",
    );
    const bundledPath = path.join(dir, "bundled-packages.json");
    if (bundled !== null) {
      writeFileSync(
        bundledPath,
        JSON.stringify(
          bundled ?? {
            packages: [{ name: "ora", version: oraVersion, lockPath: "node_modules/ora", engines: ">=20" }],
          },
        ),
      );
    }
    return { dir, bundledPath };
  }

  /** ⛔ Async spawn: the stub lives in this process (see dependabot-alert-baseline.test.ts R-axes). */
  function run(cmd: string[], dir: string, extraEnv: Record<string, string> = {}): Promise<{ rc: number; out: string }> {
    return new Promise((resolve) => {
      const child = spawn(cmd[0], cmd.slice(1), {
        cwd: dir,
        env: {
          ...process.env,
          npm_config_registry: `http://127.0.0.1:${port}`,
          npm_config_fund: "false",
          npm_config_cache: path.join(dir, ".npm-cache"),
          npm_config_fetch_retries: "0",
          npm_config_fetch_timeout: "20000",
          npm_config_fetch_retry_mintimeout: "100",
          npm_config_fetch_retry_maxtimeout: "1000",
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d) => (out += String(d)));
      child.stderr.on("data", (d) => (out += String(d)));
      const killer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.on("close", (code) => {
        clearTimeout(killer);
        resolve({ rc: code ?? -1, out });
      });
    });
  }

  const audit = (t: { dir: string; bundledPath: string }) =>
    run([process.execPath, script, "--root", t.dir, "--bundled", t.bundledPath], t.dir);

  it("B1 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a high advisory on a bundled lockfile node fails the gate and names it", async () => {
    advisories = { ora: { severity: "high", range: "<9.4.0" } };
    const t = makeTree("9.3.0");
    const { rc, out } = await audit(t);
    expect(out).toContain("bundled advisories high+ 1");
    expect(out).toContain("ora — high");
    expect(out).toContain("bundled at node_modules/ora@9.3.0");
    expect(rc).toBe(1);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B2 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 the same advisory on the patched version is not reported — npm's own range matching decides", async () => {
    advisories = { ora: { severity: "high", range: "<9.4.0" } };
    const t = makeTree("9.4.1");
    const { rc, out } = await audit(t);
    expect(out).toContain("bundled advisories high+ 0");
    expect(rc).toBe(0);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B3 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a high advisory on a package that is not bundled does not fail it", async () => {
    advisories = { "left-pad": { severity: "high", range: "*" } };
    const t = makeTree("9.3.0");
    const { rc, out } = await audit(t);
    expect(out).toContain("vulnerable names in the root lock 1");
    expect(out).toContain("bundled advisories high+ 0");
    expect(rc).toBe(0);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B4 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a moderate advisory on a bundled package is reported but does not block", async () => {
    advisories = { ora: { severity: "moderate", range: "*" } };
    const t = makeTree("9.3.0");
    const { rc, out } = await audit(t);
    expect(out).toContain("below the bar (not blocking): ora — moderate");
    expect(rc).toBe(0);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B5 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a critical advisory on a bundled package blocks", async () => {
    advisories = { ora: { severity: "critical", range: "*" } };
    const t = makeTree("9.3.0");
    const { rc, out } = await audit(t);
    expect(out).toContain("ora — critical");
    expect(rc).toBe(1);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B6 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a failing advisory endpoint is NOT JUDGED (rc=2, retryable), never clean", async () => {
    killConnections = true;
    const t = makeTree("9.3.0");
    const { rc, out } = await audit(t);
    expect(out).toContain("NOT JUDGED");
    expect(rc).toBe(2);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B7 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a missing bundled list is NOT JUDGED (rc=3), not 'nothing bundled'", async () => {
    advisories = { ora: { severity: "high", range: "*" } };
    const t = makeTree("9.3.0", null);
    const { rc, out } = await audit(t);
    expect(out).toContain("cannot read the bundled list");
    expect(rc).toBe(3);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B11 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 an empty bundled list is NOT JUDGED (rc=3) — every advisory would read as 'not bundled'", async () => {
    advisories = { ora: { severity: "high", range: "*" } };
    const t = makeTree("9.3.0", { packages: [] });
    const { rc, out } = await audit(t);
    expect(out).toContain("lists no bundled package");
    expect(rc).toBe(3);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B10 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a root without a lockfile is NOT JUDGED (rc=3) — the bundled list cannot be checked against it", async () => {
    const t = makeTree("9.3.0");
    rmSync(path.join(t.dir, "package-lock.json"));
    const { rc, out } = await audit(t);
    expect(out).toContain("NOT JUDGED — cannot read");
    expect(out).toContain("package-lock.json");
    expect(rc).toBe(3);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B12 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 an inherited omit=dev (NODE_ENV=production, npm_config_omit) does not blind the audit", async () => {
    advisories = { ora: { severity: "high", range: "<9.4.0" } };
    const t = makeTree("9.3.0");
    const { rc, out } = await run([process.execPath, script, "--root", t.dir, "--bundled", t.bundledPath], t.dir, {
      NODE_ENV: "production",
      npm_config_omit: "dev",
    });
    expect(out).toContain("bundled advisories high+ 1");
    expect(rc).toBe(1);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B13 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a bundled entry whose lockPath is not a node of the root lock is NOT JUDGED (rc=3), not clean", async () => {
    advisories = { ora: { severity: "high", range: "*" } };
    const t = makeTree("9.3.0", {
      packages: [{ name: "ora", version: "9.3.0", lockPath: "../../../elsewhere/node_modules/ora" }],
    });
    const { rc, out } = await audit(t);
    expect(out).toContain("name no node of the root lock");
    expect(out).toContain("../../../elsewhere/node_modules/ora");
    expect(rc).toBe(3);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B14 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a bundled entry without a lockPath is NOT JUDGED (rc=3), not silently dropped", async () => {
    advisories = { ora: { severity: "critical", range: "*" } };
    const t = makeTree("9.3.0", { packages: [{ name: "ora", version: "9.3.0" }] });
    const { rc, out } = await audit(t);
    expect(out).toContain("ora → (no lockPath)");
    expect(rc).toBe(3);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B15 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a high advisory that hits only another, not bundled copy of the same name does not block the bundled copy", async () => {
    advisories = {
      ora: [
        { severity: "high", range: "<9.0.0" },
        { severity: "moderate", range: "*" },
      ],
    };
    const t = makeTree("9.4.1", undefined, "8.0.0");
    const { rc, out } = await audit(t);
    expect(out).toContain("bundled advisories high+ 0");
    expect(out).toContain("below the bar (not blocking): ora — moderate");
    expect(rc).toBe(0);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B16 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a bundled version semver cannot read fails closed — the advisory blocks", async () => {
    advisories = { ora: { severity: "high", range: "<9.4.0" } };
    const t = makeTree("9.3.0", {
      packages: [{ name: "ora", version: "9.4", lockPath: "node_modules/ora" }],
    });
    const { rc, out } = await audit(t);
    expect(out).toContain("bundled at node_modules/ora@9.4");
    expect(rc).toBe(1);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B17 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a lockPath equal to an Object prototype key is not a node of the lock (rc=3)", async () => {
    advisories = { ora: { severity: "high", range: "*" } };
    const t = makeTree("9.3.0", { packages: [{ name: "ora", version: "9.3.0", lockPath: "constructor" }] });
    const { rc, out } = await audit(t);
    expect(out).toContain("ora → constructor");
    expect(rc).toBe(3);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B18 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 a copy of the script with no node_modules to load semver from is NOT JUDGED (rc=3), not a finding", async () => {
    const t = makeTree("9.3.0");
    const lonely = mkdtempSync(path.join(tmpdir(), "bundled-audit-lonely-"));
    const copy = path.join(lonely, "check-bundled-audit.mjs");
    writeFileSync(copy, readFileSync(script));
    const { rc, out } = await run([process.execPath, copy, "--root", t.dir, "--bundled", t.bundledPath], t.dir);
    expect(out).toContain("cannot load semver");
    expect(rc).toBe(3);
    rmSync(lonely, { recursive: true, force: true });
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B8 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 the gap this closes is real: --omit=dev does not see the dev-marked bundled node that B1 blocks on", async () => {
    advisories = { ora: { severity: "high", range: "<9.4.0" } };
    const t = makeTree("9.3.0");
    const omit = await run(["npm", "audit", "--omit=dev", "--audit-level=high", "--json"], t.dir);
    expect(JSON.parse(omit.out.slice(omit.out.indexOf("{"))).vulnerabilities).toEqual({});
    expect(omit.rc).toBe(0);
    const ours = await audit(t);
    expect(ours.rc).toBe(1);
    rmSync(t.dir, { recursive: true, force: true });
  });

  it("B9 @req:4eaceacd-c639-47d5-b11d-d90dfb5e43a7 the Dependabot-alert ratchet still turns red on a NEW advisory for a dev-marked bundled package", async () => {
    advisories = { ora: { severity: "high", range: "*" } };
    const t = makeTree("9.3.0");
    execFileSync("git", ["init", "-q", "."], { cwd: t.dir });
    execFileSync("git", ["add", "package.json", "package-lock.json"], { cwd: t.dir });
    const baseline = path.join(t.dir, "baseline.json");
    writeFileSync(baseline, "[]\n");
    const { rc, out } = await run([process.execPath, ratchet], t.dir, {
      DEPENDABOT_RATCHET_ROOT: t.dir,
      DEPENDABOT_RATCHET_BASELINE: baseline,
    });
    expect(out).toContain("NEW vulnerable package");
    expect(out).toContain("<root>::ora::GHSA-q2hr-2g5m-vw01");
    expect(rc).toBe(1);
    rmSync(t.dir, { recursive: true, force: true });
  });
});
