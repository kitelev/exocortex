/**
 * req bd51bdfc — the space classifier reads `exo__AssetSpace_platform` and the
 * source host (RFC abf58840 Ф2, §Ч3, AC6); the accumulator judges the
 * one-host invariant over RAW candidates before the dedupe; the device's
 * expected host is parsed fail-loud.
 *
 * Fixtures carry BOTH value forms of the platform property (UID wikilink and
 * label) and hosts that differ from github.com only by host, so a check that
 * looked at the path alone could not pass by accident.
 */
import {
  ASSET_SPACE_CLASS_UID,
  GITHUB_HOST,
  SOURCE_PLATFORM_GITHUB_UID,
  SOURCE_PLATFORM_GITLAB_UID,
  SpaceSpecAccumulator,
  classifySpaceDeclaration,
  parseExpectedHostText,
  readSpacePlatform,
  sourceHostOf,
  type SpaceClassification,
  type SpaceSpecCandidate,
} from "../../../../src/services/sync/spaceSpecCore";

const R = "@req:bd51bdfc-273a-4ab2-824f-3fb8cbe9bd3f";

function fm(
  source: string,
  platform?: unknown,
  uid = "as-1",
): Record<string, unknown> {
  return {
    exo__Asset_uid: uid,
    exo__Instance_class: [`[[${ASSET_SPACE_CLASS_UID}]]`],
    exo__AssetSpace_source: source,
    ...(platform !== undefined ? { exo__AssetSpace_platform: platform } : {}),
  };
}

function candidate(v: SpaceClassification): SpaceSpecCandidate {
  if (v.kind !== "candidate") throw new Error(`expected candidate, got ${JSON.stringify(v)}`);
  return v.candidate;
}

function reason(v: SpaceClassification): string {
  if (v.kind !== "refuse") throw new Error(`expected refuse, got ${JSON.stringify(v)}`);
  return v.reason;
}

const GITLAB_LINK = `[[${SOURCE_PLATFORM_GITLAB_UID}]]`;

describe("classifySpaceDeclaration — platform and host (req bd51bdfc)", () => {
  it(`C1 ${R} no platform on github.com is GitHub, spec unchanged`, () => {
    const c = candidate(classifySpaceDeclaration(fm("https://github.com/o/r.git"), "d.md"));
    expect(c.platform).toBe("github");
    expect(c.host).toBe(GITHUB_HOST);
    // The spec itself is byte-identical to the pre-feature one (AC2).
    expect(c.spec).toEqual({
      owner: "o",
      repo: "r",
      branch: "main",
      repoKey: "o/r#main",
      localPath: "assetspaces/o/r",
    });
  });

  it(`C2 ${R} a non-GitHub host without the platform property is refused, not skipped`, () => {
    const v = classifySpaceDeclaration(fm("https://gitlab.example.org/g/r"), "d.md");
    expect(reason(v)).toContain("source host gitlab.example.org is not github.com");
    expect(reason(v)).toContain("exo__AssetSpace_platform");
  });

  it(`C3 ${R} scp-like SSH address on another host is refused too`, () => {
    expect(
      classifySpaceDeclaration(fm("git@gitlab.example.org:g/r.git"), "d.md").kind,
    ).toBe("refuse");
  });

  it(`C4 ${R} platform GitLab (UID wikilink) reads host and key; group admits a dot`, () => {
    const c = candidate(
      classifySpaceDeclaration(fm("https://GitLab.Example.org/g.team/r.git", GITLAB_LINK), "d.md"),
    );
    expect(c.platform).toBe("gitlab");
    expect(c.host).toBe("gitlab.example.org");
    expect(c.spec.repoKey).toBe("g.team/r#main");
    expect(c.spec.localPath).toBe("assetspaces/g.team/r");
  });

  it(`C5 ${R} platform GitLab by label and as a one-element list`, () => {
    for (const p of [
      "exo__SourcePlatformGitLab",
      "[[exo__SourcePlatformGitLab]]",
      [`[[${SOURCE_PLATFORM_GITLAB_UID}|exo__SourcePlatformGitLab]]`],
    ]) {
      expect(candidate(classifySpaceDeclaration(fm("https://gl.corp/g/r", p), "d.md")).platform).toBe("gitlab");
    }
  });

  it(`C6 ${R} platform GitLab on github.com is a contradiction — refused`, () => {
    expect(reason(classifySpaceDeclaration(fm("https://github.com/o/r", GITLAB_LINK), "d.md"))).toContain(
      "GitLab but the source host is github.com",
    );
  });

  it(`C7 ${R} explicit platform GitHub on another host is refused`, () => {
    const v = classifySpaceDeclaration(
      fm("https://gl.corp/g/r", `[[${SOURCE_PLATFORM_GITHUB_UID}]]`),
      "d.md",
    );
    expect(reason(v)).toContain("is GitHub but the source host is gl.corp");
  });

  it(`C8 ${R} explicit platform GitHub on github.com is a candidate like no platform`, () => {
    const c = candidate(
      classifySpaceDeclaration(fm("https://github.com/o/r", `[[${SOURCE_PLATFORM_GITHUB_UID}]]`), "d.md"),
    );
    expect(c.platform).toBe("github");
    expect(c.spec.repoKey).toBe("o/r#main");
  });

  it(`C9 ${R} unknown platform value and two values are refused`, () => {
    expect(reason(classifySpaceDeclaration(fm("https://github.com/o/r", "[[exo__SourcePlatformS3]]"), "d.md"))).toContain(
      "unknown exo__AssetSpace_platform value",
    );
    expect(
      reason(
        classifySpaceDeclaration(
          fm("https://github.com/o/r", [GITLAB_LINK, `[[${SOURCE_PLATFORM_GITHUB_UID}]]`]),
          "d.md",
        ),
      ),
    ).toContain("carries 2 values");
  });

  it(`C10 ${R} a GitLab address of an unsupported shape is refused (subgroup, http, path prefix)`, () => {
    for (const src of [
      "https://gl.corp/g/sub/r",
      "http://gl.corp/g/r",
      "https://gl.corp/gitlab/g/r/x",
    ]) {
      expect(classifySpaceDeclaration(fm(src, GITLAB_LINK), "d.md").kind).toBe("refuse");
    }
  });

  it(`C11 ${R} a github.com address of the wrong shape stays a skip, as before`, () => {
    const v = classifySpaceDeclaration(fm("https://github.com/o/r/tree/main"), "d.md");
    expect(v.kind).toBe("skip");
  });

  it(`C12 ${R} empty platform value reads as absent (GitHub)`, () => {
    expect(readSpacePlatform({ exo__AssetSpace_platform: "" })).toEqual({ ok: true, platform: null });
    expect(readSpacePlatform({ exo__AssetSpace_platform: [] })).toEqual({ ok: true, platform: null });
  });

  it(`C14 ${R} GitHub only when proven: no readable host (schemeless, protocol-relative, backslash) is refused`, () => {
    for (const src of [
      "gitlab.example.org/g/r",
      "//gitlab.example.org/g/r",
      "https://gl.corp\\@github.com/o/r",
    ]) {
      expect(reason(classifySpaceDeclaration(fm(src), "d.md"))).toContain("is not github.com");
    }
  });

  it(`C15 ${R} a trailing DNS root dot is the same host: GitLab on github.com. is refused`, () => {
    expect(reason(classifySpaceDeclaration(fm("https://github.com./g/r", GITLAB_LINK), "d.md"))).toContain(
      "GitLab but the source host is github.com",
    );
    expect(sourceHostOf("https://GL.corp./g/r")).toBe("gl.corp");
  });

  it(`C13 ${R} sourceHostOf reads URL and scp forms, lower-cased, no port or user`, () => {
    expect(sourceHostOf("https://user@GL.corp:8443/g/r")).toBe("gl.corp");
    expect(sourceHostOf("git@github.com:o/r.git")).toBe("github.com");
    expect(sourceHostOf("not a url")).toBeNull();
  });
});

describe("SpaceSpecAccumulator — one host per vault over RAW candidates (req bd51bdfc)", () => {
  const gh = (repo: string): SpaceSpecCandidate =>
    candidate(classifySpaceDeclaration(fm(`https://github.com/o/${repo}`), `${repo}.md`));
  const gl = (owner: string, repo: string): SpaceSpecCandidate =>
    candidate(classifySpaceDeclaration(fm(`https://gl.corp/${owner}/${repo}`, GITLAB_LINK), `${repo}.md`));

  it(`A1 ${R} one key on two hosts is refused although the dedupe drops the second`, () => {
    const acc = new SpaceSpecAccumulator();
    expect(acc.offer(gh("r"))).not.toBeNull();
    expect(acc.offer(gl("o", "r"))).toBeNull(); // the dedupe consumed it
    const reasons = acc.refusalReasons();
    expect(reasons.some((r) => r.includes("repo o/r#main is declared on 2 hosts (github.com, gl.corp)"))).toBe(true);
  });

  it(`A2 ${R} two hosts in the set (different repos) are refused`, () => {
    const acc = new SpaceSpecAccumulator();
    acc.offer(gh("a"));
    acc.offer(gl("g", "b"));
    expect(acc.refusalReasons()).toEqual([
      "the vault declares sync units on 2 hosts (github.com, gl.corp) — one vault syncs with one host",
    ]);
  });

  it(`A3 ${R} a single-host set has no refusal; hostSet counts raw declarations`, () => {
    const acc = new SpaceSpecAccumulator();
    acc.offer(gh("a"));
    acc.offer(gh("a")); // duplicate declaration
    acc.offer(gh("b"));
    expect(acc.refusalReasons()).toEqual([]);
    expect(acc.hostSet()).toEqual([{ host: "github.com", platform: "github", declarations: 3 }]);
  });

  it(`A4 ${R} classifier refusals pushed through refuse() are reported first`, () => {
    const acc = new SpaceSpecAccumulator();
    acc.refuse("d.md: bad");
    acc.offer(gh("a"));
    expect(acc.refusalReasons()).toEqual(["d.md: bad"]);
  });
});

describe("parseExpectedHostText (req bd51bdfc)", () => {
  it(`E1 ${R} no file means github.com; one host line is lower-cased; comments ignored`, () => {
    expect(parseExpectedHostText(null)).toBe("github.com");
    expect(parseExpectedHostText("# pin\n\nGL.Corp:8443\n")).toBe("gl.corp:8443");
  });

  it(`E2 ${R} zero hosts, two hosts, a scheme or a path are refused`, () => {
    for (const t of ["", "# only\n", "a.org\nb.org\n", "https://gl.corp", "gl.corp/g"]) {
      expect(() => parseExpectedHostText(t)).toThrow(/invalid expected-host file \.exocortex\/exosync-host/);
    }
  });
});
