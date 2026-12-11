/**
 * @jest-environment node
 *
 * req bd51bdfc — `apply-profile` is GitHub-only (RFC abf58840 §Ч4): a
 * non-GitHub descriptor in the target set is refused while the diff is still
 * pure (no mount changes, no request), and `toHttpsGitHubUrl` refuses a
 * non-GitHub address instead of rewriting it to github.com.
 */
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

import {
  CliApplyProfileService,
  NonGitHubAssetSpaceError,
  nonGitHubReasonOf,
  toHttpsGitHubUrl,
} from "../../src/services/CliApplyProfileService";
import { ASSET_SPACE_CLASS_UID } from "../../src/services/CliProfileResolver";
import { nonGitHubDescriptorReason } from "@kitelev/exocortex-core";

const R = "@req:bd51bdfc-273a-4ab2-824f-3fb8cbe9bd3f";
const FLOOR_UID = "11111111-1111-1111-1111-111111111111";
const GL_UID = "44444444-4444-4444-4444-444444444444";
const GITLAB = "[[771b62a0-162f-43e7-bc2b-5496919f0970]]";

function writeDescriptor(root: string, uid: string, source: string, extra = "", ns = uid.slice(0, 4)): void {
  const dir = path.join(root, "assetspaces", "_registry");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, `${uid}.md`),
    `---\nexo__Asset_uid: ${uid}\nexo__Instance_class:\n  - "[[${ASSET_SPACE_CLASS_UID}]]"\nexo__AssetSpace_namespace: ${ns}\nexo__AssetSpace_source: "${source}"\n${extra}---\n`,
  );
}

describe("toHttpsGitHubUrl — refuse, not rewrite (req bd51bdfc)", () => {
  it(`P1 ${R} a non-GitHub address throws instead of becoming a github.com URL`, () => {
    expect(() => toHttpsGitHubUrl("https://gl.corp/g/r")).toThrow(
      "refusing to rewrite a non-GitHub address to github.com",
    );
    expect(() => toHttpsGitHubUrl("git@gl.corp:g/r.git")).toThrow(/host gl\.corp/);
    // No readable host is not GitHub either: these used to become github.com.
    expect(() => toHttpsGitHubUrl("gitlab.example.org/g/r")).toThrow(/host unreadable/);
    expect(() => toHttpsGitHubUrl("//gitlab.example.org/g/r")).toThrow(/host unreadable/);
  });

  it(`P2 ${R} GitHub forms are rewritten exactly as before`, () => {
    expect(toHttpsGitHubUrl("git@github.com:o/r.git")).toBe("https://github.com/o/r");
    expect(toHttpsGitHubUrl("https://github.com/o/r.git")).toBe("https://github.com/o/r");
  });

  it(`P3 ${R} nonGitHubReasonOf names platform GitLab, a foreign host, and nothing for GitHub`, () => {
    expect(nonGitHubReasonOf({ exo__AssetSpace_platform: GITLAB }, "https://gl.corp/g/r")).toBe(
      "exo__AssetSpace_platform is gitlab",
    );
    expect(nonGitHubReasonOf({}, "https://gl.corp/g/r")).toBe("source host gl.corp is not github.com");
    expect(nonGitHubReasonOf({}, "https://github.com/o/r")).toBeUndefined();
    expect(nonGitHubReasonOf({}, "gitlab.example.org/g/r")).toBe("source host (unreadable) is not github.com");
  });
});

describe("CliApplyProfileService.buildDiff — non-GitHub target refused (req bd51bdfc)", () => {
  let root: string;
  let pulls: string[];
  let svc: CliApplyProfileService;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "exo-ap-platform-"));
    pulls = [];
    svc = new CliApplyProfileService({
      vaultPath: root,
      mount: {
        pullAssetSpace: async (url: string) => {
          pulls.push(url);
        },
      } as unknown as never,
    });
    writeDescriptor(root, FLOOR_UID, "https://github.com/kitelev/exoas-exo", "", "exo");
    mkdirSync(path.join(root, "assetspaces/kitelev/exoas-exo"), { recursive: true });
    writeDescriptor(root, GL_UID, "https://gl.corp/g/r", `exo__AssetSpace_platform: "${GITLAB}"\n`);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const diffFor = (declared: string[]): unknown => {
    const { infos } = svc.scanVault();
    return svc.buildDiff({
      targetProfileUid: "p",
      targetProfileLabel: "P",
      sourceProfileUid: null,
      sourceProfileLabel: "<none>",
      result: {
        declaredOntologies: new Set([FLOOR_UID, ...declared]),
        effective: new Set([FLOOR_UID, ...declared]),
      } as unknown as never,
      infos,
    });
  };

  it(`P4 ${R} a GitLab descriptor in the target set throws NonGitHubAssetSpaceError, no pull`, () => {
    expect(() => diffFor([GL_UID])).toThrow(NonGitHubAssetSpaceError);
    expect(() => diffFor([GL_UID])).toThrow(`${GL_UID} — exo__AssetSpace_platform is gitlab`);
    expect(pulls).toEqual([]);
  });

  it(`P5 ${R} a GitLab descriptor OUTSIDE the target set does not block a GitHub-only apply`, () => {
    expect(() => diffFor([])).not.toThrow();
  });
});

describe("nonGitHubReasonOf — the same rule as the plugin's Apply profile (req de7e45bc п. 9, bug 1cdcf0a8)", () => {
  it(`P6 @req:de7e45bc-12bf-40db-83b5-a47e429fa782 the CLI rule and the core's nonGitHubDescriptorReason (the plugin's) answer every form alike`, () => {
    const forms: Array<[Record<string, unknown>, string]> = [
      [{}, "https://github.com/o/r"],
      [{}, "https://github.com/o/r.git"],
      [{}, "https://GitHub.com./o/r"],
      [{}, "git@github.com:o/r.git"],
      [{}, "https://gl.corp/g/r"],
      [{}, "https://gl.corp/g/r.git"],
      [{}, "gitlab.example.org/g/r"],
      [{}, "https://gl.corp\\@github.com/o/r"],
      [{}, ""],
      [{ exo__AssetSpace_platform: GITLAB }, "https://gl.corp/g/r"],
      [{ exo__AssetSpace_platform: GITLAB }, "https://github.com/o/r"],
      [{ exo__AssetSpace_platform: "[[exo__SourcePlatformGitHub]]" }, "https://github.com/o/r"],
      [{ exo__AssetSpace_platform: "[[exo__SourcePlatformGitHub]]" }, "https://gl.corp/g/r"],
      [{ exo__AssetSpace_platform: "[[exo__SourcePlatformGitLabb]]" }, "https://github.com/o/r"],
      [{ exo__AssetSpace_platform: [GITLAB, GITLAB] }, "https://github.com/o/r"],
      [{ exo__AssetSpace_platform: 7 }, "https://github.com/o/r"],
      [{ exo__AssetSpace_platform: "" }, "https://github.com/o/r"],
    ];
    for (const [fm, source] of forms) {
      expect([fm, source, nonGitHubDescriptorReason(fm, source)]).toEqual([fm, source, nonGitHubReasonOf(fm, source)]);
    }
    // Not vacuous: the table holds both verdicts.
    expect(forms.filter(([fm, s]) => nonGitHubDescriptorReason(fm, s) === undefined).length).toBeGreaterThan(0);
    expect(forms.filter(([fm, s]) => nonGitHubDescriptorReason(fm, s) !== undefined).length).toBeGreaterThan(0);
  });
});
