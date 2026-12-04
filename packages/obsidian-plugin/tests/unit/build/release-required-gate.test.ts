import {
  createServer,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from "http";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { execFileSync, spawn } from "child_process";
import { pathToFileURL } from "url";
import * as yaml from "js-yaml";

/**
 * Release gate — revert-verify binding (issue #4488).
 *
 * `auto-release.yml` was gated on `github.event.workflow_run.conclusion == 'success'`, i.e. on
 * the verdict of the WHOLE CI run. A job OUTSIDE branch protection's required set drags that
 * verdict to `cancelled`/`failure`, so the release is silently not cut while every required
 * check is green. MEASURED on merge `fb832b34` (#4188, 2026-10-01): 14/14 required `success`,
 * the `e2e-tests` aggregator `cancelled` at 155 s against its 2-minute budget, run `cancelled`,
 * `Auto Release` `skipped`, v17.7.25 never published.
 *
 * These axes drive the REAL script (`.github/scripts/release-required-gate.mjs`) as a process,
 * against a local HTTP server standing in for api.github.com via the platform's own
 * `GITHUB_API_URL`. Nothing is reimplemented here, and the production resolution path — URL
 * choice, request headers, paging, retry — is the thing under test.
 *
 * ⛤ Why the axes go well past the single flip D1. "Required green ⇒ release" passes a
 * naive guard that always says `true`, and such a guard trades today's silent SKIP for a silent
 * WRONG release, which is strictly worse:
 *   • D6/D7/D8 are the fail-open floor. An empty / unreadable required set makes "nothing is
 *     failing and nothing is missing" VACUOUSLY true, so the gate must fall back to the old
 *     predicate and SAY it did (`judged=false`) rather than publish on a broken measurement.
 *     That is exactly the shape `ci-watch.py` had to guard after a transient protection 403.
 *   • D12 pins the DERIVATION. A hardcoded context list would pass D1-D5 forever and silently
 *     stop gating on any newly added required check; the mutant that re-points the fetch at the
 *     admin-only endpoint (403) must therefore red D12.
 *   • D14 holds the stale-window guard in place: the SAME listing URL served an answer 12
 *     days stale, so the request's `Cache-Control` is part of the contract, asserted at the
 *     SERVER (what was received) rather than at the caller.
 *   • D10/D11 are the two "looks green but is not" shapes: an unknown conclusion must block, and
 *     a stale duplicate must not shadow a re-run's success.
 *   • D16-D21 are the class DETECTOR (the issue's second acceptance item): a skipped release at
 *     a green required set has to go RED, while every legitimate reason for publishing nothing
 *     stays green — otherwise the detector gets trained away.
 *
 * Issue #4488. Bug-fix / CI-config change — no `@req:` binding (RFC 0003 exempts bug fixes),
 * consistent with the sibling guard axes in this directory.
 */
describe("release-required-gate.mjs — release gates on the required SET, not the run verdict (#4488)", () => {
  const repoRoot = path.resolve(__dirname, "../../../../..");
  const script = path.join(
    repoRoot,
    ".github/scripts/release-required-gate.mjs",
  );

  const REQUIRED = [
    "typecheck",
    "test-coverage",
    "archgate",
    "test-component",
    "e2e-shard (1)",
    "lint",
    "detect-changes",
    "parity-gate",
    "requirements-trace",
  ];

  type CheckRun = {
    name: string;
    status?: string;
    conclusion: string | null;
    started_at?: string;
    id?: number;
  };

  type Scenario = {
    /** `null` ⇒ the branch endpoint answers 403, as the admin-only ones really do. */
    contexts: string[] | null;
    checkRuns: CheckRun[];
    /** Serve `checkRuns` across pages of this size (exercises the pager). */
    pageSize?: number;
    /**
     * The `npm-audit-exocortex` check-run, APPENDED to `checkRuns` by the stand-in (RFC f4218cfc:
     * it gates the release, not the merge). Defaults to a green run so the #4488 axes keep
     * judging what they were written for; `null` ⇒ the job left no check-run at all.
     */
    auditRun?: CheckRun | null;
    /** Steps the stand-in serves at `/actions/jobs/{id}`; an absent id ⇒ 404. */
    jobSteps?: Record<number, JobStep[]>;
    /** `/actions/jobs/{id}` answers 403 (the token lacks `actions: read`). */
    jobsForbidden?: boolean;
  };

  type JobStep = { name: string; conclusion: string | null };

  /** The step names as `.github/workflows/ci.yml` spells them (stage 2 = PR #4671). */
  const PROD_AUDIT = "npm audit (block high+ in production deps)";
  const BUNDLED_AUDIT =
    "npm audit of the packages bundled into the CLI (block high+)";
  const RATCHET =
    "Dependabot-alert ratchet (NEW vulnerable name anywhere in the lock graph)";
  const AUDIT_JOB = "npm-audit-exocortex";
  const AUDIT_ID = 900;

  const auditRun = (
    conclusion: string | null,
    id = AUDIT_ID,
    started_at = "2026-10-01T17:00:00Z",
  ): CheckRun => ({
    name: AUDIT_JOB,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    started_at,
    id,
  });

  const steps = (...pairs: [string, string | null][]): JobStep[] => [
    { name: "Set up job", conclusion: "success" },
    { name: "Checkout", conclusion: "success" },
    ...pairs.map(([name, conclusion]) => ({ name, conclusion })),
  ];

  let server: Server;
  let base = "";
  let scenario: Scenario;
  /** Every request the script actually made — the material for D12/D13/D14. */
  let seen: { url: string; cacheControl: string | undefined }[] = [];
  let tmp = "";

  const green = (names: string[]): CheckRun[] =>
    names.map((name, i) => ({
      name,
      status: "completed",
      conclusion: "success",
      started_at: "2026-10-01T17:00:00Z",
      id: 100 + i,
    }));

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? "";
      seen.push({
        url,
        cacheControl: req.headers["cache-control"] as string | undefined,
      });
      const json = (code: number, body: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };

      if (/\/branches\/[^/]+$/.test(url)) {
        if (scenario.contexts === null) {
          return json(403, {
            message: "Resource not accessible by integration",
          });
        }
        return json(200, {
          name: "main",
          protection: {
            enabled: true,
            required_status_checks: { contexts: scenario.contexts },
          },
        });
      }

      if (url.includes("/check-runs")) {
        const all =
          scenario.auditRun === null || scenario.auditRun === undefined
            ? scenario.checkRuns
            : [...scenario.checkRuns, scenario.auditRun];
        const size = scenario.pageSize ?? 100;
        const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? "1");
        const slice = all.slice((page - 1) * size, page * size);
        return json(200, {
          total_count: all.length,
          check_runs: slice,
        });
      }

      const job = /\/actions\/jobs\/(\d+)$/.exec(url);
      if (job) {
        if (scenario.jobsForbidden)
          return json(403, {
            message: "Resource not accessible by integration",
          });
        const st = scenario.jobSteps?.[Number(job[1])];
        if (!st) return json(404, { message: "Not Found" });
        return json(200, { id: Number(job[1]), steps: st });
      }

      return json(404, { message: `unexpected path ${url}` });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    seen = [];
    tmp = mkdtempSync(path.join(tmpdir(), "release-gate-"));
    scenario = {
      contexts: [...REQUIRED],
      checkRuns: green(REQUIRED),
      auditRun: auditRun("success"),
      jobSteps: {
        [AUDIT_ID]: steps([PROD_AUDIT, "success"], [RATCHET, "success"]),
      },
    };
  });

  afterEach(() => {
    if (tmp && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
  });

  /**
   * Run the script as a child process and collect rc + output.
   *
   * ⛔ ASYNCHRONOUS on purpose. `spawnSync` deadlocks here: it blocks this process's event loop,
   * and the loop is what serves the stand-in API — so the child waits for a response that cannot
   * be produced until the child exits. The symptom is a run that hangs with an empty log, not a
   * failing assertion, which is why it is written down rather than left to be rediscovered.
   */
  const run = (
    args: string[],
    env: Partial<Record<string, string>>,
  ): Promise<{ rc: number; stdout: string }> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, ...args], {
        cwd: repoRoot,
        env: { ...process.env, ...env } as NodeJS.ProcessEnv,
      });
      let buf = "";
      child.stdout.on("data", (d) => (buf += String(d)));
      child.stderr.on("data", (d) => (buf += String(d)));
      child.on("error", reject);
      child.on("close", (code) => resolve({ rc: code ?? -1, stdout: buf }));
    });

  /** Run the gate as the workflow runs it; return its outputs plus rc and stdout. */
  const runGate = async (
    overrides: Partial<Record<string, string>> = {},
  ): Promise<{ rc: number; out: Record<string, string>; stdout: string }> => {
    const outputFile = path.join(
      tmp,
      `gh-output-${Math.random().toString(36).slice(2)}`,
    );
    const { rc, stdout } = await run([], {
      GITHUB_API_URL: base,
      GITHUB_REPOSITORY: "kitelev/exocortex",
      HEAD_SHA: "fb832b34657d4e10ae6a08df62e8bc8a2cd72260",
      GH_TOKEN: "test-token",
      GITHUB_OUTPUT: outputFile,
      GATE_RETRY_BACKOFF_MS: "1",
      GITHUB_STEP_SUMMARY: "",
      ...overrides,
    });
    const out: Record<string, string> = {};
    if (existsSync(outputFile)) {
      for (const line of readFileSync(outputFile, "utf8").split("\n")) {
        const eq = line.indexOf("=");
        if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
      }
    }
    return { rc, out, stdout };
  };

  /** Run the audit mode as the workflow runs it. */
  const runAudit = (
    env: Partial<Record<string, string>>,
  ): Promise<{ rc: number; stdout: string }> =>
    run(["--audit"], { GITHUB_STEP_SUMMARY: "", ...env });

  /* ── The gate ─────────────────────────────────────────────────────────────────────────── */

  it("D1 releases when every required check is green even though the RUN was cancelled", async () => {
    // The #4488 flip, on the real historical input: a non-required job took the run verdict
    // down, the required set did not notice, and the release must still be cut.
    const { rc, out } = await runGate({ WORKFLOW_CONCLUSION: "cancelled" });
    expect(out.release).toBe("true");
    expect(out.judged).toBe("true");
    expect(out.required_n).toBe(String(REQUIRED.length));
    expect(out.green_n).toBe(String(REQUIRED.length));
    expect(rc).toBe(0);
  });

  it("D2 refuses when a required check failed, whatever the run verdict says", async () => {
    scenario.checkRuns = [
      ...green(REQUIRED.filter((n) => n !== "lint")),
      { name: "lint", status: "completed", conclusion: "failure", id: 1 },
    ];
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(out.release).toBe("false");
    expect(out.judged).toBe("true");
    expect(out.reason).toContain("lint=failure");
  });

  it("D3 refuses when a required context has no check-run at all (missing ≠ satisfied)", async () => {
    scenario.checkRuns = green(REQUIRED.filter((n) => n !== "parity-gate"));
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(out.release).toBe("false");
    expect(out.reason).toContain("parity-gate");
    expect(out.green_n).toBe(String(REQUIRED.length - 1));
  });

  it("D4 refuses while a required check is still pending (conclusion null)", async () => {
    scenario.checkRuns = [
      ...green(REQUIRED.filter((n) => n !== "archgate")),
      { name: "archgate", status: "in_progress", conclusion: null, id: 2 },
    ];
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "cancelled" });
    expect(out.release).toBe("false");
    expect(out.reason).toContain("archgate=pending");
  });

  it("D5 ignores a NON-required job that failed — that is the whole point of the fix", async () => {
    // ⛤ Until RFC f4218cfc this axis also fed a red `npm-audit-exocortex` and expected a release.
    // That job is now a RELEASE-ONLY check (D23-D32): a red AUDIT step withholds the release,
    // a red RATCHET step does not (D23). The non-required job left here is the aggregator.
    scenario.checkRuns = [
      ...green(REQUIRED),
      {
        name: "e2e-tests",
        status: "completed",
        conclusion: "cancelled",
        id: 3,
      },
    ];
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "failure" });
    expect(out.release).toBe("true");
    expect(out.judged).toBe("true");
  });

  it("D6 does NOT release on an empty required set — a vacuous green is no verdict", async () => {
    scenario.contexts = [];
    const { rc, out } = await runGate({ WORKFLOW_CONCLUSION: "cancelled" });
    expect(out.judged).toBe("false");
    expect(out.release).toBe("false"); // the fallback predicate, which `cancelled` fails
    expect(out.reason).toContain("required-set-unavailable");
    expect(rc).toBe(2); // "no verdict", distinct from a judged false
  });

  it("D7 falls back to the old predicate when the required set is unreadable (403)", async () => {
    scenario.contexts = null;
    const good = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(good.out.judged).toBe("false");
    expect(good.out.release).toBe("true"); // never LOOSER than the predicate it replaced
    expect(good.rc).toBe(2);

    const bad = await runGate({ WORKFLOW_CONCLUSION: "failure" });
    expect(bad.out.release).toBe("false");
  });

  it("D8 withholds a verdict when the check-run listing is empty but the required set is not", async () => {
    scenario.checkRuns = [];
    scenario.auditRun = null;
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "cancelled" });
    expect(out.judged).toBe("false");
    expect(out.reason).toContain("check-runs listing empty");
  });

  it("D9 treats skipped/neutral required checks as satisfied (docs-only runs still release)", async () => {
    scenario.checkRuns = [
      ...green(
        REQUIRED.filter(
          (n) => !["e2e-shard (1)", "test-component"].includes(n),
        ),
      ),
      {
        name: "e2e-shard (1)",
        status: "completed",
        conclusion: "skipped",
        id: 5,
      },
      {
        name: "test-component",
        status: "completed",
        conclusion: "neutral",
        id: 6,
      },
    ];
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(out.release).toBe("true");
    expect(out.green_n).toBe(String(REQUIRED.length));
  });

  it("D10 blocks on an UNKNOWN conclusion rather than reading it as green", async () => {
    scenario.checkRuns = [
      ...green(REQUIRED.filter((n) => n !== "typecheck")),
      { name: "typecheck", status: "completed", conclusion: "stale", id: 7 },
    ];
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(out.release).toBe("false");
    expect(out.reason).toContain("typecheck=stale");
  });

  it("D11 prefers the most recent check-run when a name appears twice (re-run beats stale red)", async () => {
    scenario.checkRuns = [
      ...green(REQUIRED.filter((n) => n !== "lint")),
      {
        name: "lint",
        status: "completed",
        conclusion: "failure",
        started_at: "2026-10-01T17:00:00Z",
        id: 10,
      },
      {
        name: "lint",
        status: "completed",
        conclusion: "success",
        started_at: "2026-10-01T18:30:00Z",
        id: 11,
      },
    ];
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "cancelled" });
    expect(out.release).toBe("true");
  });

  it("D12 DERIVES the required set from the branch object (not from a list in the repo)", async () => {
    await runGate({ WORKFLOW_CONCLUSION: "success" });
    const branchCalls = seen.filter((s) => /\/branches\//.test(s.url));
    expect(branchCalls.length).toBeGreaterThan(0);
    // The admin-only endpoints answer 403 to a job token (measured), so the gate must not use
    // them; and nothing may be read from a file in the repo.
    expect(branchCalls.every((s) => !s.url.includes("/protection"))).toBe(true);
    expect(seen.some((s) => s.url.includes("/check-runs"))).toBe(true);
  });

  it("D13 pages the check-run listing instead of judging page 1 only", async () => {
    const filler: CheckRun[] = Array.from({ length: 140 }, (_, i) => ({
      name: `filler-${i}`,
      status: "completed",
      conclusion: "success",
      id: 1000 + i,
    }));
    // The required contexts sit AFTER the first page, so a non-paging gate reads them as missing.
    scenario.checkRuns = [...filler, ...green(REQUIRED)];
    scenario.pageSize = 100;
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "cancelled" });
    expect(out.release).toBe("true");
    expect(
      seen.filter((s) => s.url.includes("/check-runs")).length,
    ).toBeGreaterThan(1);
  });

  it("D14 sends Cache-Control: no-cache on every API read (stale windows measured at 12 days)", async () => {
    await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(seen.length).toBeGreaterThan(0);
    // Asserted on what the SERVER received: a caller-side assertion would survive the header
    // being dropped on the wire. The guard is kept for its cost asymmetry (free against a false
    // release verdict), NOT for a measured rate — see the script's `api()` header — and an axis
    // is what keeps a free guard from falling off unnoticed.
    expect(seen.every((s) => (s.cacheControl ?? "").includes("no-cache"))).toBe(
      true,
    );
  });

  /* ── Release-only checks (RFC f4218cfc): the audit gates the RELEASE, not the MERGE ──────── */

  it("D23 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b a red RATCHET alone does not withhold the release (the 6cc3d2d7 shape)", async () => {
    // Measured on main 6cc3d2d7 (2026-12-02): the job was red only because the ratchet met a
    // dev-only advisory; the production audit step was green and the release was legitimate.
    scenario.auditRun = auditRun("failure");
    scenario.jobSteps = {
      [AUDIT_ID]: steps([PROD_AUDIT, "success"], [RATCHET, "failure"]),
    };
    const { rc, out } = await runGate({ WORKFLOW_CONCLUSION: "failure" });
    expect(out.release).toBe("true");
    expect(out.judged).toBe("true");
    expect(out.release_only_blocked).toBe("");
    expect(rc).toBe(0);
  });

  it("D24 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b a failing AUDIT step withholds the release though every required check is green", async () => {
    scenario.auditRun = auditRun("failure");
    scenario.jobSteps = {
      [AUDIT_ID]: steps([PROD_AUDIT, "failure"], [RATCHET, "skipped"]),
    };
    const { rc, out } = await runGate({ WORKFLOW_CONCLUSION: "failure" });
    expect(out.release).toBe("false");
    expect(out.judged).toBe("true"); // a verdict, not a fallback
    expect(out.green_n).toBe(String(REQUIRED.length));
    expect(out.reason).toContain("release-only check not satisfied");
    expect(out.release_only_blocked).toContain(`'${PROD_AUDIT}'=failure`);
    expect(rc).toBe(0);
  });

  it("D25 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b the stage-2 bundled-package step is judged too — a step SKIPPED after a failed build blocks", async () => {
    // After PR #4671 the job builds the CLI before auditing its bundled packages; a failed
    // build skips that audit step. An audit that did not run must not read as one that passed.
    scenario.auditRun = auditRun("failure");
    scenario.jobSteps = {
      [AUDIT_ID]: steps(
        [PROD_AUDIT, "success"],
        [
          "Build the CLI (self-contained check + bundled-package list)",
          "failure",
        ],
        [BUNDLED_AUDIT, "skipped"],
        [RATCHET, "skipped"],
      ),
    };
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "failure" });
    expect(out.release).toBe("false");
    expect(out.release_only_blocked).toContain(`'${BUNDLED_AUDIT}'=skipped`);
  });

  it("D26 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b the audit job left no check-run — missing is not satisfied", async () => {
    scenario.auditRun = null;
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(out.release).toBe("false");
    expect(out.judged).toBe("true");
    expect(out.release_only_blocked).toBe(`${AUDIT_JOB}=missing`);
  });

  it("D27 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b the audit job is still running — no release yet, and its steps are not read", async () => {
    scenario.auditRun = auditRun(null);
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(out.release).toBe("false");
    expect(out.release_only_blocked).toBe(`${AUDIT_JOB}=pending`);
    expect(seen.some((x) => x.url.includes("/actions/jobs/"))).toBe(false);
  });

  it("D28 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b unreadable steps of a RED job withhold the release (audit vs ratchet unknown)", async () => {
    scenario.auditRun = auditRun("failure");
    scenario.jobsForbidden = true;
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "failure" });
    expect(out.release).toBe("false");
    expect(out.judged).toBe("true");
    expect(out.release_only_blocked).toContain("could not be read");
  });

  it("D29 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b unreadable steps of a GREEN job release — the conclusion already proves the steps", async () => {
    scenario.jobsForbidden = true;
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(out.release).toBe("true");
    expect(out.reason).toContain("steps unread");
  });

  it("D30 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b a job with no step named 'npm audit…' withholds the release (renamed or removed)", async () => {
    scenario.jobSteps = { [AUDIT_ID]: steps([RATCHET, "success"]) };
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(out.release).toBe("false");
    // Loud, not silent: the refusal names the job AND the prefix it looked for.
    expect(out.release_only_blocked).toBe(
      `${AUDIT_JOB}=success: no step named 'npm audit…' (renamed or removed?)`,
    );
  });

  it("D31 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b a re-run is judged by the steps of its LATEST attempt", async () => {
    // Attempt 1 failed its audit step; the re-run (a new job id) passed. The gate must fetch the
    // steps of the re-run, not of the attempt the listing happened to return first.
    scenario.checkRuns = [
      ...green(REQUIRED),
      auditRun("failure", 901, "2026-10-01T17:00:00Z"),
    ];
    scenario.auditRun = auditRun("success", 902, "2026-10-01T18:30:00Z");
    scenario.jobSteps = {
      901: steps([PROD_AUDIT, "failure"]),
      902: steps([PROD_AUDIT, "success"]),
    };
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "failure" });
    expect(out.release).toBe("true");
    const jobCalls = seen
      .filter((x) => x.url.includes("/actions/jobs/"))
      .map((x) => x.url.replace(/^.*\/actions\/jobs\//, ""));
    expect(jobCalls).toEqual(["902"]);
  });

  /**
   * The release-only list as the SCRIPT declares it, joined to the job it names in ci.yml. Read
   * from the script (not repeated here), so a renamed job or step fails D32/D34-D36 rather than
   * silently on every release afterwards (a missing check withholds every release with rc 0).
   */
  type CiStep = { name?: string; if?: unknown; "continue-on-error"?: unknown };
  type CiJob = { if?: unknown; name?: string; steps?: CiStep[] };
  const releaseOnlyInCi = (): {
    job: string;
    stepPrefix: string;
    def: CiJob | undefined;
    auditSteps: CiStep[];
  }[] => {
    const listed = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import(${JSON.stringify(pathToFileURL(script).href)}).then((m) => console.log(JSON.stringify(m.RELEASE_ONLY_CHECKS)))`,
        ],
        { encoding: "utf8" },
      ),
    ) as { job: string; stepPrefix: string }[];
    const ci = yaml.load(
      readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8"),
    ) as { jobs: Record<string, CiJob> };
    expect(listed.length).toBeGreaterThan(0); // input canary: an empty list judges nothing
    return listed.map(({ job, stepPrefix }) => {
      const def = ci.jobs[job];
      return {
        job,
        stepPrefix,
        def,
        auditSteps: (def?.steps ?? []).filter((st) =>
          (st.name ?? "").startsWith(stepPrefix),
        ),
      };
    });
  };

  it("D32 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b ci.yml defines the job the gate waits on, named by its key (the check-run name)", () => {
    for (const { job, def } of releaseOnlyInCi()) {
      expect({ job, defined: def !== undefined }).toEqual({
        job,
        defined: true,
      });
      // The check-run carries the job KEY only when the job sets no `name:`.
      expect({ job, name: def?.name ?? job }).toEqual({ job, name: job });
    }
  });

  it("D34 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b that job has no job-level `if:` — a skipped audit would withhold the release", () => {
    for (const { job, def } of releaseOnlyInCi())
      expect({ job, jobIf: def?.if ?? null }).toEqual({ job, jobIf: null });
  });

  it("D35 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b that job carries at least one step whose name begins with the gate's prefix", () => {
    for (const { job, stepPrefix, auditSteps } of releaseOnlyInCi())
      expect({ job, stepPrefix, n: auditSteps.length > 0 }).toEqual({
        job,
        stepPrefix,
        n: true,
      });
  });

  it("D36 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b no audit step is conditional or allowed to fail (its conclusion must mean what it says)", () => {
    for (const { auditSteps } of releaseOnlyInCi())
      for (const st of auditSteps)
        expect({
          step: st.name,
          if: st.if ?? null,
          coe: st["continue-on-error"] ?? null,
        }).toEqual({ step: st.name, if: null, coe: null });
  });

  it("D37 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b a CANCELLED audit step withholds the release (a timeout mid-audit is not a pass)", async () => {
    // After PR #4671 the job builds the CLI and loops twice; a cancel by its budget can land
    // inside the bundled audit.
    scenario.auditRun = auditRun("cancelled");
    scenario.jobSteps = {
      [AUDIT_ID]: steps(
        [PROD_AUDIT, "success"],
        [
          "Build the CLI (self-contained check + bundled-package list)",
          "success",
        ],
        [BUNDLED_AUDIT, "cancelled"],
      ),
    };
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "cancelled" });
    expect(out.release).toBe("false");
    expect(out.release_only_blocked).toBe(
      `${AUDIT_JOB}: '${BUNDLED_AUDIT}'=cancelled`,
    );
    expect(out.release_only_state).toBe("withheld");
  });

  it("D38 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b a SKIPPED audit job (no steps ran) withholds the release as unjudged", async () => {
    scenario.auditRun = auditRun("skipped");
    scenario.jobSteps = { [AUDIT_ID]: [] };
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(out.release).toBe("false");
    expect(out.release_only_state).toBe("unjudged");
  });

  it("D39 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b unreadable steps vouch only for `success` — a skipped job with no steps read blocks", async () => {
    scenario.auditRun = auditRun("skipped");
    scenario.jobsForbidden = true;
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(out.release).toBe("false");
    expect(out.release_only_blocked).toContain(
      "skipped and its steps could not be read",
    );
  });

  it("D40 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b the gate names WHY the release-only check held the release: withheld vs unjudged vs ok", async () => {
    // Ratchet-only red ⇒ ok.
    scenario.auditRun = auditRun("failure");
    scenario.jobSteps = {
      [AUDIT_ID]: steps([PROD_AUDIT, "success"], [RATCHET, "failure"]),
    };
    expect(
      (await runGate({ WORKFLOW_CONCLUSION: "failure" })).out
        .release_only_state,
    ).toBe("ok");
    // Audit step red ⇒ withheld.
    scenario.jobSteps = { [AUDIT_ID]: steps([PROD_AUDIT, "failure"]) };
    expect(
      (await runGate({ WORKFLOW_CONCLUSION: "failure" })).out
        .release_only_state,
    ).toBe("withheld");
    // Red job, steps unreadable ⇒ unjudged.
    scenario.jobsForbidden = true;
    expect(
      (await runGate({ WORKFLOW_CONCLUSION: "failure" })).out
        .release_only_state,
    ).toBe("unjudged");
    // Missing job ⇒ unjudged.
    scenario.jobsForbidden = false;
    scenario.auditRun = null;
    expect(
      (await runGate({ WORKFLOW_CONCLUSION: "success" })).out
        .release_only_state,
    ).toBe("unjudged");
  });

  it("D41 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b the release audit goes RED when a release-only check could not be judged", async () => {
    const { rc, stdout } = await runAudit({
      GATE_JUDGED: "true",
      GATE_RELEASE: "false",
      GATE_RELEASE_ONLY_STATE: "unjudged",
      GATE_REASON:
        "every one of 14 required context(s) is satisfied; release-only check not satisfied — npm-audit-exocortex=failure and its steps could not be read (HTTP 502)",
      AR_RESULT: "skipped",
    });
    expect(rc).toBe(1);
    expect(stdout).toContain("RELEASE-ONLY-UNJUDGED");
  });

  it("D42 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b the release audit names a release withheld BY THE AUDIT, without blaming the required set", async () => {
    const { rc, stdout } = await runAudit({
      GATE_JUDGED: "true",
      GATE_RELEASE: "false",
      GATE_RELEASE_ONLY_STATE: "withheld",
      GATE_REASON:
        "every one of 14 required context(s) is satisfied; release-only check not satisfied — npm-audit-exocortex: 'npm audit (block high+ in production deps)'=failure",
      AR_RESULT: "skipped",
    });
    expect(rc).toBe(0);
    expect(stdout).toContain("WITHHELD-BY-AUDIT");
    expect(stdout).not.toContain("required set not satisfied");
  });

  it("D44 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b auto-release.yml carries the release-only state from the gate into the audit job", () => {
    const wf = yaml.load(
      readFileSync(
        path.join(repoRoot, ".github/workflows/auto-release.yml"),
        "utf8",
      ),
    ) as {
      jobs: Record<
        string,
        {
          outputs?: Record<string, string>;
          steps?: { env?: Record<string, string> }[];
        }
      >;
    };
    expect(wf.jobs.gate?.outputs?.release_only_state).toBe(
      "${{ steps.gate.outputs.release_only_state }}",
    );
    expect(
      (wf.jobs.audit?.steps ?? []).some(
        (st) =>
          st.env?.GATE_RELEASE_ONLY_STATE ===
          "${{ needs.gate.outputs.release_only_state }}",
      ),
    ).toBe(true);
  });

  it("D45 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b every step of the audit job that RUNS an audit carries the gate's prefix", () => {
    // D35 only asks for ONE prefixed step. A second audit step renamed out of the prefix (after
    // PR #4671: the bundled-package audit) would leave D35 green while it silently stopped gating
    // the release — so the match is derived from what the step RUNS, not from its name.
    const RUNS_AN_AUDIT = /\bnpm audit\b|check-bundled-audit/;
    const ci = yaml.load(
      readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8"),
    ) as {
      jobs: Record<string, { steps?: { name?: string; run?: string }[] }>;
    };
    for (const { job, stepPrefix } of releaseOnlyInCi()) {
      const offenders = (ci.jobs[job]?.steps ?? [])
        .filter((st) => RUNS_AN_AUDIT.test(st.run ?? ""))
        .filter((st) => !(st.name ?? "").startsWith(stepPrefix))
        .map((st) => st.name ?? "<unnamed>");
      expect({ job, offenders }).toEqual({ job, offenders: [] });
    }
  });

  it("D46 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b with the REQUIRED set red, the release-only state stays empty (no false unjudged alarm)", async () => {
    // A cancelled CI run: a required check failed AND the audit job left no check-run. The
    // required set already refused, so the release-only verdict changes nothing — the release
    // audit must not go red with "every required check is satisfied" (review round 2).
    scenario.checkRuns = [
      ...green(REQUIRED.filter((n) => n !== "lint")),
      { name: "lint", status: "completed", conclusion: "failure", id: 1 },
    ];
    scenario.auditRun = null;
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "cancelled" });
    expect(out.release).toBe("false");
    expect(out.release_only_state).toBe("");
    const audit = await runAudit({
      GATE_JUDGED: out.judged,
      GATE_RELEASE: out.release,
      GATE_REASON: out.reason,
      GATE_RELEASE_ONLY_STATE: out.release_only_state,
      AR_RESULT: "skipped",
    });
    expect(audit.rc).toBe(0);
    expect(audit.stdout).toContain("NO-RELEASE-EXPECTED");
  });

  it("D47 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b a pending audit job is reported as UNJUDGED, not as an audit that failed", async () => {
    // Split from D27 (review round 2): D27 holds "no release", this axis holds the NAME — a
    // pending job relabelled `withheld` would keep the release audit green.
    scenario.auditRun = auditRun(null);
    const { out } = await runGate({ WORKFLOW_CONCLUSION: "success" });
    expect(out.release_only_state).toBe("unjudged");
  });

  it("D33 @req:3c40a54f-0cda-42f0-87e3-82da637b5b9b the gate job of auto-release.yml may read job steps (actions: read) and runs this script", () => {
    // Without `actions: read` every /actions/jobs read is a 403 in production: a green audit job
    // still releases (D29), but a job red ONLY by its ratchet withholds the release (D28) — the
    // whole-job gate this requirement rejected would come back silently through the token.
    const wf = yaml.load(
      readFileSync(
        path.join(repoRoot, ".github/workflows/auto-release.yml"),
        "utf8",
      ),
    ) as {
      jobs: Record<
        string,
        { permissions?: Record<string, string>; steps?: { run?: string }[] }
      >;
    };
    const gate = wf.jobs.gate;
    expect(gate?.permissions?.actions).toBe("read");
    expect(
      (gate?.steps ?? []).some(
        (st) =>
          (st.run ?? "").trim() ===
          "node .github/scripts/release-required-gate.mjs",
      ),
    ).toBe(true);
  });

  /* ── The class detector ───────────────────────────────────────────────────────────────── */

  it("D16 goes RED when the required set is green and the release job did NOT run", async () => {
    const { rc, stdout } = await runAudit({
      GATE_JUDGED: "true",
      GATE_RELEASE: "true",
      GATE_REASON: "every one of 14 required context(s) is satisfied",
      AR_RESULT: "skipped",
    });
    expect(rc).toBe(1);
    expect(stdout).toContain("SILENT-SKIP");
  });

  it("D17 stays green on a release that actually happened", async () => {
    const { rc, stdout } = await runAudit({
      GATE_JUDGED: "true",
      GATE_RELEASE: "true",
      AR_RESULT: "success",
      AR_HAS_COMMITS: "true",
      AR_TAG_EXISTS: "false",
    });
    expect(rc).toBe(0);
    expect(stdout).toContain("RELEASED");
  });

  it("D18 stays green when there was nothing to release", async () => {
    const { rc, stdout } = await runAudit({
      GATE_JUDGED: "true",
      GATE_RELEASE: "true",
      AR_RESULT: "success",
      AR_HAS_COMMITS: "false",
    });
    expect(rc).toBe(0);
    expect(stdout).toContain("NOTHING-TO-RELEASE");
  });

  it("D19 stays green when the computed tag already exists", async () => {
    const { rc, stdout } = await runAudit({
      GATE_JUDGED: "true",
      GATE_RELEASE: "true",
      AR_RESULT: "success",
      AR_HAS_COMMITS: "true",
      AR_TAG_EXISTS: "true",
    });
    expect(rc).toBe(0);
    expect(stdout).toContain("ALREADY-RELEASED");
  });

  it("D20 does not cry wolf when the gate could not judge (transient 403)", async () => {
    // A red run on every transient would train the reader to ignore this job, so an unjudged
    // outcome gets its OWN name and stays green.
    const { rc, stdout } = await runAudit({
      GATE_JUDGED: "false",
      GATE_RELEASE: "false",
      GATE_REASON:
        "required-set-unavailable — fell back to workflow_run.conclusion=cancelled",
      AR_RESULT: "skipped",
    });
    expect(rc).toBe(0);
    expect(stdout).toContain("UNJUDGED");
  });

  it("D21 stays green when the gate legitimately refused to release", async () => {
    const { rc, stdout } = await runAudit({
      GATE_JUDGED: "true",
      GATE_RELEASE: "false",
      GATE_REASON: "required not satisfied — failing=[lint=failure] missing=[]",
      AR_RESULT: "skipped",
    });
    expect(rc).toBe(0);
    expect(stdout).toContain("NO-RELEASE-EXPECTED");
  });

  it("D22 does not read an ABSENT release output as a `false` (missing ≠ false)", async () => {
    // `AR_HAS_COMMITS` unset must not be classified as "nothing to release": that would hide a
    // genuine miss behind a legitimate-looking reason.
    const { rc, stdout } = await runAudit({
      GATE_JUDGED: "true",
      GATE_RELEASE: "true",
      AR_RESULT: "success",
    });
    expect(rc).toBe(0);
    expect(stdout).toContain("RELEASED");
    expect(stdout).not.toContain("NOTHING-TO-RELEASE");
  });
});
