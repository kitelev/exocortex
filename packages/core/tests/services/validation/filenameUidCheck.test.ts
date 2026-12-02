/**
 * filename-uid check (RFC dc99ef69, step 1; req f1d250e9). A UUID-named file
 * whose `exo__Asset_uid` declares a different uid is a finding; non-UUID names,
 * assets without a uid, and the same uid in another case are not.
 *
 * Axis names are F<N> — the machine key of the mutant driver
 * (filenameUidCheck.spec.json, filenameUidCheck.registry.spec.json).
 */
import {
  VaultCheckRunner,
  createDefaultCheckRegistry,
  filenameUidCheck,
  CHECK_ID_FILENAME_UID,
  KNOWN_CHECK_IDS,
  type VaultAssetRecord,
} from "../../../src/services/validation";

const REQ = "@req:f1d250e9-5fd5-49ff-97a1-708738ab5d3e";

const NAME_UID = "abcdef12-2222-4333-8444-55555555aaaa";
const OTHER_UID = "9999fedc-8888-4777-8666-4444444bbbbb";

function asset(path: string, fm: Record<string, unknown>): VaultAssetRecord {
  return { path, frontmatter: fm };
}

describe("filename-uid check (RFC dc99ef69)", () => {
  it(`F1 ${REQ} a UUID-named file declaring a different exo__Asset_uid is a finding naming the path and both uids`, () => {
    const findings = filenameUidCheck({
      assets: [
        asset(`assetspaces/kitelev/exoas-my/my/${NAME_UID}.md`, {
          exo__Asset_uid: OTHER_UID,
        }),
      ],
    });
    expect(findings.map((f) => f.path)).toEqual([
      `assetspaces/kitelev/exoas-my/my/${NAME_UID}.md`,
    ]);
    expect(findings[0].message).toContain(NAME_UID);
    expect(findings[0].message).toContain(OTHER_UID);
  });

  it(`F2 ${REQ} the same uid in another case is the same identity — not a finding`, () => {
    const findings = filenameUidCheck({
      assets: [
        asset(`a/${NAME_UID}.md`, { exo__Asset_uid: NAME_UID.toUpperCase() }),
        asset(`b/${OTHER_UID.toUpperCase()}.md`, { exo__Asset_uid: OTHER_UID }),
      ],
    });
    expect(findings).toEqual([]);
  });

  it(`F3 ${REQ} non-UUID file names are out of scope — daily, weekly, legacy, 8-char prefix, non-hex and short-group names`, () => {
    const findings = filenameUidCheck({
      assets: [
        asset("pn/2026-12-02.md", { exo__Asset_uid: OTHER_UID }),
        asset("period/2026-W49.md", { exo__Asset_uid: OTHER_UID }),
        asset("exoass/idx-rules.md", { exo__Asset_uid: OTHER_UID }),
        asset("x/11111111.md", { exo__Asset_uid: OTHER_UID }),
        asset("x/zzzzzzzz-zzzz-4zzz-8zzz-zzzzzzzzzzzz.md", { exo__Asset_uid: OTHER_UID }),
        asset("x/11111111-2222-4333-8444-55555555555.md", { exo__Asset_uid: OTHER_UID }),
      ],
    });
    expect(findings).toEqual([]);
  });

  it(`F4 ${REQ} a UUID-named file without a string uid (absent, blank, number, list, object) is not a finding`, () => {
    const findings = filenameUidCheck({
      assets: [
        asset(`a/${NAME_UID}.md`, {}),
        asset(`b/${NAME_UID}.md`, { exo__Asset_uid: "   " }),
        asset(`c/${NAME_UID}.md`, { exo__Asset_uid: 42 }),
        asset(`d/${NAME_UID}.md`, { exo__Asset_uid: [OTHER_UID] }),
        asset(`e/${NAME_UID}.md`, { exo__Asset_uid: { uid: OTHER_UID } }),
      ],
    });
    expect(findings).toEqual([]);
  });

  it(`F5 ${REQ} the check is registered in the default registry under its check-id, and the runner reports it as fail`, async () => {
    const registry = createDefaultCheckRegistry();
    expect(registry.get(CHECK_ID_FILENAME_UID)?.label).toBe("filename-uid");
    const report = await new VaultCheckRunner(registry).runWithContext(
      { assets: [asset(`a/${NAME_UID}.md`, { exo__Asset_uid: OTHER_UID })] },
      [CHECK_ID_FILENAME_UID],
    );
    expect(report.ok).toBe(false);
    expect(report.results).toHaveLength(1);
    expect(report.results[0].label).toBe("filename-uid");
    expect(report.results[0].status).toBe("fail");
    expect(report.results[0].findings.map((f) => f.path)).toEqual([`a/${NAME_UID}.md`]);
  });

  it(`F6 ${REQ} a UUID only embedded in a longer name (prefix or suffix) is not a UUID name`, () => {
    const findings = filenameUidCheck({
      assets: [
        asset(`a/x-${NAME_UID}.md`, { exo__Asset_uid: OTHER_UID }),
        asset(`a/${NAME_UID}-copy.md`, { exo__Asset_uid: OTHER_UID }),
      ],
    });
    expect(findings).toEqual([]);
  });

  it(`F7 ${REQ} every offending file is reported, in path order, including a file at the vault root`, () => {
    const findings = filenameUidCheck({
      assets: [
        asset(`z/${NAME_UID}.md`, { exo__Asset_uid: OTHER_UID }),
        asset(`${OTHER_UID}.md`, { exo__Asset_uid: NAME_UID }),
        asset(`m/${OTHER_UID}.md`, { exo__Asset_uid: OTHER_UID }),
      ],
    });
    expect(findings.map((f) => f.path)).toEqual([`${OTHER_UID}.md`, `z/${NAME_UID}.md`]);
  });

  it(`F8 ${REQ} an upper-case UUID file name declaring a different uid is still a finding`, () => {
    const findings = filenameUidCheck({
      assets: [asset(`a/${NAME_UID.toUpperCase()}.md`, { exo__Asset_uid: OTHER_UID })],
    });
    expect(findings.map((f) => f.path)).toEqual([`a/${NAME_UID.toUpperCase()}.md`]);
  });

  it(`F9 ${REQ} exo__Asset_uid is compared after trimming surrounding whitespace`, () => {
    const findings = filenameUidCheck({
      assets: [
        asset(`a/${NAME_UID}.md`, { exo__Asset_uid: `  ${NAME_UID}\t` }),
        asset(`b/${NAME_UID}.md`, { exo__Asset_uid: `  ${OTHER_UID} ` }),
      ],
    });
    expect(findings.map((f) => f.path)).toEqual([`b/${NAME_UID}.md`]);
  });

  it(`F10 ${REQ} a UUID-named file at the vault root (no folder) declaring another uid is a finding`, () => {
    const findings = filenameUidCheck({
      assets: [asset(`${NAME_UID}.md`, { exo__Asset_uid: OTHER_UID })],
    });
    expect(findings.map((f) => f.path)).toEqual([`${NAME_UID}.md`]);
  });

  it(`F11 ${REQ} the check-id is a known check-id (what validate vault --all and the enabled-set reader use)`, () => {
    expect(KNOWN_CHECK_IDS.has(CHECK_ID_FILENAME_UID)).toBe(true);
  });

  it(`F12 ${REQ} findings are ordered by code unit, not by locale (upper-case folder before lower-case)`, () => {
    const findings = filenameUidCheck({
      assets: [
        asset(`a/${NAME_UID}.md`, { exo__Asset_uid: OTHER_UID }),
        asset(`Z/${OTHER_UID}.md`, { exo__Asset_uid: NAME_UID }),
      ],
    });
    expect(findings.map((f) => f.path)).toEqual([`Z/${OTHER_UID}.md`, `a/${NAME_UID}.md`]);
  });
});
