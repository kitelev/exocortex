/**
 * @jest-environment node
 *
 * req bd51bdfc — ExoSync CLI commands read the platform and host of the
 * declared set from the descriptors, refuse a set the run must not guess about
 * (non-GitHub host without the platform property, one key on two hosts, two
 * hosts) and bind the token to the device's expected host
 * (`.exocortex/exosync-host`) BEFORE the first request (RFC abf58840 Ф2,
 * AC6). The hosts line goes to stderr before the first request.
 *
 * "No request" is observed on the transport factory itself (it is never even
 * built) and "no token" on an env Proxy that records every key READ — a
 * refusal that read GITHUB_TOKEN and then stopped would still fail H6/H7.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { FakeGitHubRepo, mdAsset } from "../../../../core/tests/unit/services/sync/fakeGitHub";
import { runExosyncSync } from "../../../src/commands/exosync-sync";
import { runExosyncParity } from "../../../src/commands/exosync-parity";
import { runQuarantineList } from "../../../src/commands/exosync-quarantine";
import {
  HostBindingRefusal,
  resolveBoundToken,
} from "../../../src/services/exosyncHostBinding";
import type { RestCommitTransport } from "@kitelev/exocortex-core";

const R = "@req:bd51bdfc-273a-4ab2-824f-3fb8cbe9bd3f";
const AS = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";
const GITLAB = "[[771b62a0-162f-43e7-bc2b-5496919f0970]]";
const FAKE_PAT = "ghp_" + "D".repeat(36);

interface Decl {
  source: string;
  platform?: string;
  /** Mount folder to create (materialized); omitted ⇒ not mounted. */
  mount?: string;
}

function vaultWith(decls: Decl[], expectedHost?: string): { vault: string; cleanup: () => void } {
  const vault = mkdtempSync(path.join(tmpdir(), "exosync-host-"));
  decls.forEach((d, i) => {
    const platform = d.platform !== undefined ? `exo__AssetSpace_platform: "${d.platform}"\n` : "";
    writeFileSync(
      path.join(vault, `decl-${i}.md`),
      `---\nexo__Asset_uid: decl-${i}\nexo__Instance_class:\n  - "[[${AS}]]"\nexo__AssetSpace_source: ${d.source}\n${platform}---\n\nDeclaration\n`,
    );
    if (d.mount !== undefined) {
      const full = path.join(vault, d.mount, "assets/a.md");
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, mdAsset(`u-${i}`));
    }
  });
  if (expectedHost !== undefined) {
    mkdirSync(path.join(vault, ".exocortex"), { recursive: true });
    writeFileSync(path.join(vault, ".exocortex/exosync-host"), expectedHost);
  }
  return { vault, cleanup: () => rmSync(vault, { recursive: true, force: true }) };
}

/** Env Proxy recording every key read. */
function recordingEnv(values: Record<string, string>): { env: NodeJS.ProcessEnv; reads: string[] } {
  const reads: string[] = [];
  const env = new Proxy(values, {
    get(target, key) {
      if (typeof key === "string") reads.push(key);
      return (target as Record<string, string>)[key as string];
    },
  }) as NodeJS.ProcessEnv;
  return { env, reads };
}

interface Run {
  code: number;
  out: string[];
  err: string[];
  events: string[];
  factoryCalls: number;
  /** `[token, apiBase]` of each transport-factory call. */
  factoryArgs: Array<[string, string | undefined]>;
  ghCalls: number;
  reads: string[];
}

async function runCmd(
  which: "push" | "parity",
  vault: string,
  envValues: Record<string, string>,
  extra: { token?: string; tokenFromGh?: boolean; apiBase?: string } = {},
): Promise<Run> {
  const gh = new FakeGitHubRepo({ "assets/a.md": mdAsset("u-remote") });
  const inner = gh.transport();
  const events: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  let factoryCalls = 0;
  const factoryArgs: Array<[string, string | undefined]> = [];
  let ghCalls = 0;
  const { env, reads } = recordingEnv(envValues);
  const transportFactory = (token: string, apiBase?: string): RestCommitTransport => {
    factoryCalls += 1;
    factoryArgs.push([token, apiBase]);
    return async (req) => {
      events.push(`REQ ${req.url}`);
      return inner(req);
    };
  };
  const deps = {
    transportFactory,
    ghTokenRunner: () => {
      ghCalls += 1;
      return FAKE_PAT;
    },
    env,
    out: (l: string) => out.push(l),
    err: (l: string) => {
      err.push(l);
      events.push(`ERR ${l}`);
    },
  };
  const opts = { vault, ...extra };
  const code =
    which === "push"
      ? await runExosyncSync("push", opts, deps)
      : await runExosyncParity(opts, deps);
  return { code, out, err, events, factoryCalls, factoryArgs, ghCalls, reads };
}

const TOKEN_KEYS = ["GITHUB_TOKEN", "GH_TOKEN", "GITLAB_TOKEN"];
const tokenReads = (r: Run): string[] => r.reads.filter((k) => TOKEN_KEYS.includes(k));

describe("exosync host binding (req bd51bdfc)", () => {
  it(`H1 ${R} a GitHub set: hosts line on stderr BEFORE the first request, token from GITHUB_TOKEN`, async () => {
    const fx = vaultWith([{ source: "https://github.com/o/r", mount: "assetspaces/o/r" }]);
    try {
      const r = await runCmd("push", fx.vault, { GITHUB_TOKEN: FAKE_PAT });
      expect(r.code).toBe(0);
      const hostsAt = r.events.findIndex((e) =>
        e.startsWith("ERR [ExoSync hosts] github.com (github, 1 declaration(s)); bound to github.com (default)"),
      );
      const firstReq = r.events.findIndex((e) => e.startsWith("REQ "));
      expect(hostsAt).not.toBe(-1);
      expect(firstReq).toBeGreaterThan(hostsAt);
      expect(r.factoryCalls).toBe(1);
    } finally {
      fx.cleanup();
    }
    // A real push round on the fake remote — slower than the refusal axes.
  }, 30000);

  it(`H2 ${R} a non-GitHub host without the platform property: exit 2, no transport, no token read`, async () => {
    const fx = vaultWith([{ source: "https://gitlab.example.org/g/r", mount: "assetspaces/g/r" }]);
    try {
      const r = await runCmd("push", fx.vault, { GITHUB_TOKEN: FAKE_PAT });
      expect(r.code).toBe(2);
      expect(r.factoryCalls).toBe(0);
      expect(tokenReads(r)).toEqual([]);
      expect(r.err.join("\n")).toContain(
        "source host gitlab.example.org is not github.com and the declaration carries no exo__AssetSpace_platform",
      );
    } finally {
      fx.cleanup();
    }
  });

  it(`H3 ${R} one owner/repo on two hosts is refused although the second is a duplicate key`, async () => {
    const fx = vaultWith([
      { source: "https://github.com/o/r", mount: "assetspaces/o/r" },
      { source: "https://gl.corp/o/r", platform: GITLAB },
    ]);
    try {
      const r = await runCmd("push", fx.vault, { GITHUB_TOKEN: FAKE_PAT });
      expect(r.code).toBe(2);
      expect(r.factoryCalls).toBe(0);
      expect(r.err.join("\n")).toContain("repo o/r#main is declared on 2 hosts (github.com, gl.corp)");
    } finally {
      fx.cleanup();
    }
  });

  it(`H4 ${R} two hosts in the set (an unmounted GitLab declaration counts too) are refused`, async () => {
    const fx = vaultWith([
      { source: "https://github.com/o/r", mount: "assetspaces/o/r" },
      { source: "https://gl.corp/g/other", platform: GITLAB },
    ]);
    try {
      const r = await runCmd("parity", fx.vault, { GITHUB_TOKEN: FAKE_PAT });
      expect(r.code).toBe(2);
      expect(r.factoryCalls).toBe(0);
      expect(r.err.join("\n")).toContain("declares sync units on 2 hosts (github.com, gl.corp)");
    } finally {
      fx.cleanup();
    }
  });

  it(`H5 ${R} a GitLab set on a device that expects github.com: refused, no token read, no transport`, async () => {
    const fx = vaultWith([{ source: "https://gl.corp/g/r", platform: GITLAB, mount: "assetspaces/g/r" }]);
    try {
      const r = await runCmd("push", fx.vault, { GITHUB_TOKEN: FAKE_PAT, GITLAB_TOKEN: "glpat-x" }, {
        tokenFromGh: true,
      });
      expect(r.code).toBe(2);
      expect(r.factoryCalls).toBe(0);
      expect(r.ghCalls).toBe(0);
      expect(tokenReads(r)).toEqual([]);
      expect(r.err.join("\n")).toContain(
        "point at gl.corp, but this device expects github.com (default — no .exocortex/exosync-host)",
      );
    } finally {
      fx.cleanup();
    }
  });

  it(`H6 ${R} @req:10ae04a4-080d-457e-9575-de1376fc459f a GitLab set on its expected host: hosts line, then the GitLab transport on https://<host>/api/v4 with GITLAB_TOKEN — GITHUB_TOKEN never read`, async () => {
    const fx = vaultWith(
      [{ source: "https://gl.corp/g/r", platform: GITLAB, mount: "assetspaces/g/r" }],
      "gl.corp\n",
    );
    try {
      const r = await runCmd("parity", fx.vault, { GITHUB_TOKEN: FAKE_PAT, GITLAB_TOKEN: "glpat-x" });
      expect(r.factoryArgs).toEqual([["glpat-x", "https://gl.corp/api/v4"]]);
      expect(tokenReads(r)).toEqual(["GITLAB_TOKEN"]);
      const text = r.err.join("\n");
      expect(text).toContain("[ExoSync hosts] gl.corp (gitlab, 1 declaration(s)); bound to gl.corp (.exocortex/exosync-host)");
      const firstReq = r.events.find((e) => e.startsWith("REQ "));
      expect(firstReq).toBe("REQ https://gl.corp/api/v4/version");
      expect(r.events.filter((e) => e.startsWith("REQ ")).every((e) => e.startsWith("REQ https://gl.corp/api/v4/"))).toBe(true);
      expect(r.events.findIndex((e) => e.startsWith("ERR [ExoSync hosts]"))).toBeLessThan(r.events.indexOf(firstReq!));
    } finally {
      fx.cleanup();
    }
  });

  it(`H12 @req:10ae04a4-080d-457e-9575-de1376fc459f an --api-base off the bound GitLab host is refused before the token is read`, async () => {
    const fx = vaultWith(
      [{ source: "https://gl.corp/g/r", platform: GITLAB, mount: "assetspaces/g/r" }],
      "gl.corp\n",
    );
    try {
      const r = await runCmd("push", fx.vault, { GITLAB_TOKEN: "glpat-x" }, { apiBase: "https://api.github.com" });
      expect(r.code).toBe(2);
      expect(r.factoryCalls).toBe(0);
      expect(tokenReads(r)).toEqual([]);
      expect(r.err.join("\n")).toContain("--api-base https://api.github.com is not an https address on the bound host gl.corp");
    } finally {
      fx.cleanup();
    }
  });

  it(`H13 @req:10ae04a4-080d-457e-9575-de1376fc459f an http --api-base on the bound host is refused — the token never travels in clear text`, async () => {
    const fx = vaultWith(
      [{ source: "https://gl.corp/g/r", platform: GITLAB, mount: "assetspaces/g/r" }],
      "gl.corp\n",
    );
    try {
      const r = await runCmd("push", fx.vault, { GITLAB_TOKEN: "glpat-x" }, { apiBase: "http://gl.corp/api/v4" });
      expect(r.code).toBe(2);
      expect(r.factoryCalls).toBe(0);
      expect(tokenReads(r)).toEqual([]);
      expect(r.err.join("\n")).toContain("--api-base http://gl.corp/api/v4 is not an https address on the bound host gl.corp");
    } finally {
      fx.cleanup();
    }
  });

  it(`H14 @req:10ae04a4-080d-457e-9575-de1376fc459f a bound host written with the default port is the same host — no refusal, the base drops the port`, async () => {
    const fx = vaultWith(
      [{ source: "https://gl.corp:443/g/r", platform: GITLAB, mount: "assetspaces/g/r" }],
      "gl.corp:443\n",
    );
    try {
      const r = await runCmd("push", fx.vault, { GITLAB_TOKEN: "glpat-x" });
      expect(r.err.join("\n")).not.toContain("--api-base");
      expect(r.factoryArgs).toEqual([["glpat-x", "https://gl.corp/api/v4"]]);
    } finally {
      fx.cleanup();
    }
  });

  it(`H7 ${R} a GitHub set on a device pinned to another host is refused`, async () => {
    const fx = vaultWith([{ source: "https://github.com/o/r", mount: "assetspaces/o/r" }], "gl.corp");
    try {
      const r = await runCmd("push", fx.vault, { GITHUB_TOKEN: FAKE_PAT });
      expect(r.code).toBe(2);
      expect(r.factoryCalls).toBe(0);
      expect(tokenReads(r)).toEqual([]);
      expect(r.err.join("\n")).toContain("point at github.com, but this device expects gl.corp (.exocortex/exosync-host)");
    } finally {
      fx.cleanup();
    }
  });

  it(`H8 ${R} a malformed expected-host file is refused, not read as "any host"`, async () => {
    const fx = vaultWith([{ source: "https://github.com/o/r", mount: "assetspaces/o/r" }], "https://github.com\n");
    try {
      const r = await runCmd("parity", fx.vault, { GITHUB_TOKEN: FAKE_PAT });
      expect(r.code).toBe(2);
      expect(r.factoryCalls).toBe(0);
      expect(r.err.join("\n")).toContain("invalid expected-host file .exocortex/exosync-host");
    } finally {
      fx.cleanup();
    }
  });

  it(`H9 ${R} a GitLab address of an unsupported shape is refused, not skipped`, async () => {
    const fx = vaultWith([{ source: "https://gl.corp/g/sub/r", platform: GITLAB }], "gl.corp");
    try {
      const r = await runCmd("push", fx.vault, { GITLAB_TOKEN: "glpat-x" });
      expect(r.code).toBe(2);
      expect(r.factoryCalls).toBe(0);
      expect(r.err.join("\n")).toContain("GitLab source is not a plain https://<host>/<group>/<repo> URL");
    } finally {
      fx.cleanup();
    }
  });

  it(`H10 ${R} quarantine refuses a two-host set before a transport is built`, async () => {
    const fx = vaultWith([
      { source: "https://github.com/o/r", mount: "assetspaces/o/r" },
      { source: "https://gl.corp/g/x", platform: GITLAB },
    ]);
    try {
      let factoryCalls = 0;
      await expect(
        runQuarantineList({ vault: fx.vault, token: FAKE_PAT }, {
          transportFactory: () => {
            factoryCalls += 1;
            return async () => {
              throw new Error("no request expected");
            };
          },
          env: {},
          out: () => undefined,
          err: () => undefined,
        }),
      ).rejects.toThrow("declares sync units on 2 hosts");
      expect(factoryCalls).toBe(0);
    } finally {
      fx.cleanup();
    }
  });

  it(`H11 ${R} quarantine refuses a classifier refusal even when the remaining set is single-host GitHub`, async () => {
    // The two-host case (H10) is also refused by the binding's own check; here
    // only the classifier refusal stands between the set and a GitHub run.
    const fx = vaultWith([
      { source: "https://github.com/o/r", mount: "assetspaces/o/r" },
      { source: "https://gitlab.example.org/g/r" },
    ]);
    try {
      let factoryCalls = 0;
      await expect(
        runQuarantineList({ vault: fx.vault, token: FAKE_PAT }, {
          transportFactory: () => {
            factoryCalls += 1;
            return async () => {
              throw new Error("no request expected");
            };
          },
          env: {},
          out: () => undefined,
          err: () => undefined,
        }),
      ).rejects.toThrow("source host gitlab.example.org is not github.com");
      expect(factoryCalls).toBe(0);
    } finally {
      fx.cleanup();
    }
  });
});

describe("resolveBoundToken (req bd51bdfc)", () => {
  const gitlab = { host: "gl.corp", platform: "gitlab" as const, expectedHostSource: "device" as const };
  const github = { host: "github.com", platform: "github" as const, expectedHostSource: "default" as const };

  it(`T1 ${R} GitLab: GITLAB_TOKEN is used and GITHUB_TOKEN / GH_TOKEN are never read`, () => {
    const { env, reads } = recordingEnv({ GITHUB_TOKEN: FAKE_PAT, GH_TOKEN: FAKE_PAT, GITLAB_TOKEN: "glpat-x" });
    const token = resolveBoundToken(gitlab, {}, env, () => {
      throw new Error("GitHub resolver must not be called");
    });
    expect(token).toBe("glpat-x");
    expect(reads.filter((k) => k === "GITHUB_TOKEN" || k === "GH_TOKEN")).toEqual([]);
  });

  it(`T2 ${R} GitLab: --token-from-gh is refused; a missing token names GITLAB_TOKEN; --token wins`, () => {
    expect(() => resolveBoundToken(gitlab, { tokenFromGh: true }, {}, () => FAKE_PAT)).toThrow(HostBindingRefusal);
    expect(() => resolveBoundToken(gitlab, {}, { GITHUB_TOKEN: FAKE_PAT }, () => FAKE_PAT)).toThrow(/GITLAB_TOKEN/);
    expect(resolveBoundToken(gitlab, { token: "explicit" }, { GITLAB_TOKEN: "env" }, () => FAKE_PAT)).toBe("explicit");
  });

  it(`T4 ${R} GitLab: --token-from-gh is refused even when GITLAB_TOKEN is set`, () => {
    expect(() =>
      resolveBoundToken(gitlab, { tokenFromGh: true }, { GITLAB_TOKEN: "glpat-x" }, () => FAKE_PAT),
    ).toThrow("--token-from-gh resolves a GitHub token; the vault syncs with gl.corp (gitlab)");
  });

  it(`T3 ${R} GitHub delegates to the historical resolver unchanged`, () => {
    expect(resolveBoundToken(github, { tokenFromGh: true }, {}, () => "from-history")).toBe("from-history");
  });
});
