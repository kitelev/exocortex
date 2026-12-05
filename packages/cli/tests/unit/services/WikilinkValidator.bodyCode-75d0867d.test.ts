import { jest, describe, it, expect, beforeEach } from "@jest/globals";

/**
 * Ticket 75d0867d — `set-body` refused a body that quotes a bash test in
 * inline code:
 *
 *     ❌ Error: Wikilink [["$a" > "$b"]] — file not found in vault      (rc=3)
 *
 * The only escape, `--skip-wikilink-validation`, dropped validation for every
 * real link of the note (the bash-pitfalls reference 6d28cf7d carries 9).
 *
 * `validateBody` asks core's `bodyWikilinks` — the extractor of the
 * `broken-links` check (req 58d05ded §2) — which `[[…]]` of a body is a link:
 * code fences, inline code and comments are not. The REAL core function runs
 * here (`@kitelev/exocortex-core` maps to core/src); only the fs adapter is
 * stubbed, and it resolves exactly the targets an axis names, so an axis
 * fails the moment a code-quoted target reaches the lookup.
 *
 * Axes K1–K11; revert-verify mutants in
 * WikilinkValidator.bodyCode-75d0867d.spec.json.
 */

const mockFsAdapter = {
  getMarkdownFiles: jest.fn(),
  getFileMetadata: jest.fn(),
  readFile: jest.fn(),
  fileExists: jest.fn<(path: string) => Promise<boolean>>(),
  createFile: jest.fn(),
  updateFile: jest.fn(),
  writeFile: jest.fn(),
  deleteFile: jest.fn(),
  renameFile: jest.fn(),
  createDirectory: jest.fn(),
  directoryExists: jest.fn(),
  findFilesByMetadata:
    jest.fn<(query: Record<string, unknown>) => Promise<string[]>>(),
  findFileByUID: jest.fn<(uid: string) => Promise<string | null>>(),
  findFileByUidFilename: jest.fn<(uid: string) => Promise<string | null>>(),
  findFileByLinkpath: jest.fn<(target: string) => Promise<string | null>>(),
};

jest.unstable_mockModule("../../../src/adapters/NodeFsAdapter.js", () => ({
  NodeFsAdapter: jest.fn(() => mockFsAdapter),
}));

const { WikilinkValidator, WikilinkNotFoundError } = await import(
  "../../../src/services/WikilinkValidator.js"
);

const LIVE_UID = "11111111-1111-4111-8111-111111111111";

/** Targets the lookup was asked about, in order. */
function looked(): string[] {
  return [
    ...mockFsAdapter.findFileByLinkpath.mock.calls.map((c) => c[0]),
    ...mockFsAdapter.findFileByUidFilename.mock.calls.map((c) => c[0]),
  ];
}

describe("WikilinkValidator.validateBody — code is not a link (ticket 75d0867d)", () => {
  let validator: InstanceType<typeof WikilinkValidator>;

  beforeEach(() => {
    jest.clearAllMocks();
    validator = new WikilinkValidator(mockFsAdapter as never);
    // Only the live UID and the `ems__Task` linkpath resolve; anything else
    // the validator asks about throws.
    mockFsAdapter.findFileByUidFilename.mockImplementation(async (uid: string) =>
      uid === LIVE_UID ? `notes/${LIVE_UID}.md` : null,
    );
    mockFsAdapter.findFileByUID.mockResolvedValue(null);
    mockFsAdapter.findFileByLinkpath.mockImplementation(async (t: string) =>
      t === "ems__Task" ? "assetspaces/x/ems__Task.md" : null,
    );
  });

  it("K1 a bash test in inline code is not looked up (the reported body)", async () => {
    await expect(
      validator.validateBody('compare with `[[ "$a" > "$b" ]]` in bash\n'),
    ).resolves.toBeUndefined();
    expect(looked()).toEqual([]);
  });

  it("K2 a [[…]] inside a ``` fenced block is not looked up", async () => {
    await expect(
      validator.validateBody(
        "text\n```bash\nif [[ -n fenced-missing ]]; then :; fi\n```\nafter\n",
      ),
    ).resolves.toBeUndefined();
    expect(looked()).toEqual([]);
  });

  it("K3 a [[…]] inside a ~~~ fenced block is not looked up", async () => {
    await expect(
      validator.validateBody("~~~\n[[tilde-fenced-missing]]\n~~~\n"),
    ).resolves.toBeUndefined();
    expect(looked()).toEqual([]);
  });

  it("K4 ⛔ a REAL dangling link next to code is still refused", async () => {
    await expect(
      validator.validateBody(
        '`[[ "$a" > "$b" ]]` and the broken [[no-such-target]] link\n',
      ),
    ).rejects.toThrow(WikilinkNotFoundError);
    expect(looked()).toEqual(["no-such-target"]);
  });

  it("K5 a live link next to code is accepted and is the ONLY target looked up", async () => {
    await expect(
      validator.validateBody(
        `Live [[${LIVE_UID}]].\n\n\`[[inline-missing]]\`\n\n\`\`\`\n[[fenced-missing]]\n\`\`\`\n`,
      ),
    ).resolves.toBeUndefined();
    expect(looked()).toEqual([LIVE_UID]);
  });

  it("K6 ⛔ CRLF body: a dangling link AFTER a closed fence is still refused", async () => {
    // Without LF normalisation the `` ```\r `` closing fence never closes the
    // block, the trailing link is read as code and slips through unvalidated.
    await expect(
      validator.validateBody(
        "```\r\ncode [[fenced-missing]]\r\n```\r\nbroken [[no-such-target]]\r\n",
      ),
    ).rejects.toThrow(WikilinkNotFoundError);
    expect(looked()).toEqual(["no-such-target"]);
  });

  it("K7 a POSIX class OUTSIDE code is still skipped (#4219)", async () => {
    await expect(
      validator.validateBody("grep -qE '(^|[[:space:]])--help'\n"),
    ).resolves.toBeUndefined();
    expect(looked()).toEqual([]);
  });

  it("K8 the label after | is not part of the target", async () => {
    await expect(
      validator.validateBody("a [[ems__Task|Task class]] link\n"),
    ).resolves.toBeUndefined();
    expect(looked()).toEqual(["ems__Task"]);
  });

  it("K9 links inside HTML and Obsidian comments are not looked up", async () => {
    await expect(
      validator.validateBody(
        "<!-- [[html-comment-missing]] -->\n%% [[pct-comment-missing]] %%\n",
      ),
    ).resolves.toBeUndefined();
    expect(looked()).toEqual([]);
  });

  it("K10 an empty target is skipped, not looked up as an empty linkpath", async () => {
    await expect(validator.validateBody("odd [[|alias only]] form\n")).resolves.toBeUndefined();
    expect(looked()).toEqual([]);
  });

  it("K11 property values keep the whole-string rule: validateValue still checks code-quoted links", async () => {
    // Scope guard: the body rule must not leak into set-property / create,
    // whose values are not markdown bodies.
    await expect(
      validator.validateValue("`[[no-such-target]]`"),
    ).rejects.toThrow(WikilinkNotFoundError);
  });
});
