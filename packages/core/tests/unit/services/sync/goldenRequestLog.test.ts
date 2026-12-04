/**
 * The golden-recording comparator itself (req f54823ff): a divergence names
 * the scenario and the first differing request, the token value never reaches
 * the record, and the fixture is rewritten only on explicit request.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import {
  GOLDEN_REQUIREMENT,
  describeScenarioDiff,
  finishGolden,
  goldenUpdateRequested,
  serializeGolden,
  toRecorded,
  type GoldenFile,
  type GoldenScenario,
} from "./goldenRequestLog";

const REQ = GOLDEN_REQUIREMENT;

function scenario(): GoldenScenario {
  return {
    requests: [
      { method: "GET", url: "https://api.github.com/repos/o/r/git/refs/heads/main" },
      { method: "GET", url: "https://api.github.com/repos/o/r/git/commits/aaa" },
      {
        method: "POST",
        url: "https://api.github.com/repos/o/r/git/trees",
        contentType: "application/json",
        body: '{"base_tree":"aaa","tree":[]}',
        headers: { Accept: "application/vnd.github+json" },
      },
    ],
    watermarks: {
      "o/r#main": { lastSyncedSha: "aaa", rootTreeSha: "ttt", files: [] },
    },
  };
}

function clone(s: GoldenScenario): GoldenScenario {
  return JSON.parse(JSON.stringify(s)) as GoldenScenario;
}

describe("golden request log — divergence report", () => {
  it(`D1 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 an identical sequence reports no divergence`, () => {
    expect(describeScenarioDiff("s", scenario(), scenario())).toBeNull();
  });

  it(`D2 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 an EXTRA request is named by its position`, () => {
    const actual = clone(scenario());
    actual.requests.splice(1, 0, {
      method: "GET",
      url: "https://api.github.com/repos/o/r/git/refs/heads/main",
    });
    const msg = describeScenarioDiff("sync", actual, scenario());
    expect(msg).toMatch(/^scenario "sync": request #2 differs/);
    expect(msg).toMatch(/golden has 3 request\(s\), actual 4/);
  });

  it(`D3 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 a MISSING request is named by its position`, () => {
    const actual = clone(scenario());
    actual.requests.pop();
    const msg = describeScenarioDiff("sync", actual, scenario());
    expect(msg).toMatch(/request #3 differs/);
    expect(msg).toMatch(/actual: <none>/);
  });

  it(`D4 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 a REORDERED pair is named at the first swapped position`, () => {
    const actual = clone(scenario());
    [actual.requests[0], actual.requests[1]] = [actual.requests[1], actual.requests[0]];
    expect(describeScenarioDiff("sync", actual, scenario())).toMatch(/request #1 differs/);
  });

  it(`D5 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 a changed URL, body or header is each a divergence`, () => {
    const url = clone(scenario());
    url.requests[1].url += "?x=1";
    expect(describeScenarioDiff("s", url, scenario())).toMatch(/request #2 differs/);
    const body = clone(scenario());
    body.requests[2].body = '{"base_tree":"aaa","tree":[ ]}';
    expect(describeScenarioDiff("s", body, scenario())).toMatch(/request #3 differs/);
    const header = clone(scenario());
    header.requests[2].headers = { Accept: "application/json" };
    expect(describeScenarioDiff("s", header, scenario())).toMatch(/request #3 differs/);
  });

  it(`D6 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 a watermark change with identical requests is reported as such`, () => {
    const actual = clone(scenario());
    actual.watermarks["o/r#main"].lastSyncedSha = "bbb";
    expect(describeScenarioDiff("s", actual, scenario())).toMatch(
      /^scenario "s": watermarks differ/,
    );
  });

  it(`D7 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 a scenario absent from the golden recording is named`, () => {
    expect(describeScenarioDiff("new", scenario(), undefined)).toMatch(
      /^scenario "new": absent from the golden recording/,
    );
  });
});

describe("golden request log — token redaction", () => {
  it(`D8 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 the Authorization token value is replaced, the scheme and other headers kept`, () => {
    const rec = toRecorded({
      method: "GET",
      url: "u",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer secret-value-123",
        "User-Agent": "exocortex-cli",
      },
    });
    expect(rec.headers).toEqual({
      Accept: "application/vnd.github+json",
      Authorization: "Bearer <TOKEN>",
      "User-Agent": "exocortex-cli",
    });
    expect(JSON.stringify(rec)).not.toContain("secret-value-123");
    // Every byte but the credential survives: the separator as written, and
    // nothing of a token followed by trailing whitespace or a further word.
    for (const [value, expected] of [
      ["Bearer secret ", "Bearer <TOKEN>"],
      ["Bearer\tsecret", "Bearer\t<TOKEN>"],
      ["Bearer  secret extra", "Bearer  <TOKEN>"],
    ] as const) {
      expect(toRecorded({ method: "GET", url: "u", headers: { Authorization: value } }).headers).toEqual({
        Authorization: expected,
      });
    }
  });
});

describe("golden request log — further divergences", () => {
  it("D15 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 a watermark FILE byte change with identical requests and records is reported", () => {
    const golden = { ...clone(scenario()), watermarkFile: '{"version":1,"repos":{}}\n' };
    const actual = { ...clone(scenario()), watermarkFile: '{"version":1, "repos":{}}\n' };
    expect(describeScenarioDiff("s", actual, golden)).toMatch(
      /^scenario "s": the watermark file bytes differ/,
    );
  });

  it("D14 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 an Authorization value without a scheme is replaced whole", () => {
    const rec = toRecorded({
      method: "GET",
      url: "u",
      headers: { authorization: "bare-token-value-xyz" },
    });
    expect(rec.headers).toEqual({ authorization: "<TOKEN>" });
  });

  it("D16 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 a request's responseType is recorded when set and absent otherwise", () => {
    expect(toRecorded({ method: "GET", url: "u", responseType: "bytes" })).toEqual({
      method: "GET",
      url: "u",
      responseType: "bytes",
    });
    expect("responseType" in toRecorded({ method: "GET", url: "u" })).toBe(false);
  });
});

describe("golden request log — explicit regeneration only", () => {
  let dir: string;
  const prev = process.env.EXOSYNC_GOLDEN_UPDATE;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "golden-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (prev === undefined) delete process.env.EXOSYNC_GOLDEN_UPDATE;
    else process.env.EXOSYNC_GOLDEN_UPDATE = prev;
  });

  const file = (): string => path.join(dir, "g.json");
  const golden = (s: GoldenScenario): GoldenFile => ({
    requirement: REQ,
    layer: "test",
    scenarios: { s },
  });

  it(`D9 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 a normal run never rewrites a diverging fixture — it throws and leaves the bytes`, () => {
    delete process.env.EXOSYNC_GOLDEN_UPDATE;
    const stored = serializeGolden(golden(scenario()));
    writeFileSync(file(), stored);
    const changed = clone(scenario());
    changed.requests.pop();
    expect(() => finishGolden(file(), golden(changed))).toThrow(/request #3 differs/);
    expect(readFileSync(file(), "utf-8")).toBe(stored);
  });

  it(`D10 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 a missing fixture fails the normal run instead of being created`, () => {
    delete process.env.EXOSYNC_GOLDEN_UPDATE;
    expect(() => finishGolden(file(), golden(scenario()))).toThrow(/is missing/);
  });

  it(`D11 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 EXOSYNC_GOLDEN_UPDATE=1 rewrites the fixture with the recorded bytes`, () => {
    process.env.EXOSYNC_GOLDEN_UPDATE = "1";
    writeFileSync(file(), "stale");
    finishGolden(file(), golden(scenario()));
    expect(readFileSync(file(), "utf-8")).toBe(serializeGolden(golden(scenario())));
  });

  it(`D13 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 only the value "1" asks for a rewrite — "0", "" and "true" do not`, () => {
    expect(goldenUpdateRequested({ EXOSYNC_GOLDEN_UPDATE: "1" })).toBe(true);
    for (const v of ["0", "", "true", "yes"]) {
      expect([v, goldenUpdateRequested({ EXOSYNC_GOLDEN_UPDATE: v })]).toEqual([v, false]);
    }
    expect(goldenUpdateRequested({})).toBe(false);
    process.env.EXOSYNC_GOLDEN_UPDATE = "0";
    const stored = serializeGolden(golden(scenario()));
    writeFileSync(file(), stored);
    const changed = clone(scenario());
    changed.requests.pop();
    expect(() => finishGolden(file(), golden(changed))).toThrow(/request #3 differs/);
    expect(readFileSync(file(), "utf-8")).toBe(stored);
  });

  it(`D12 @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 a matching run passes and keeps the fixture bytes`, () => {
    delete process.env.EXOSYNC_GOLDEN_UPDATE;
    const stored = serializeGolden(golden(scenario()));
    writeFileSync(file(), stored);
    expect(() => finishGolden(file(), golden(clone(scenario())))).not.toThrow();
    expect(readFileSync(file(), "utf-8")).toBe(stored);
  });
});
