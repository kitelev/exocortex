/**
 * broken-links check (RFC dc99ef69, step 2; req 58d05ded). Every wikilink of
 * every note must open a file of THIS vault by the Obsidian rule; the check is
 * red while at least one link is broken.
 *
 * Axis names are B<N> — the machine key of the mutant driver
 * (brokenLinksCheck.check.spec.json, brokenLinksCheck.wikilinks.spec.json).
 */
import {
  VaultCheckRunner,
  createDefaultCheckRegistry,
  brokenLinksCheck,
  bodyWikilinks,
  frontmatterWikilinks,
  CHECK_ID_BROKEN_LINKS,
  KNOWN_CHECK_IDS,
  type CheckContext,
  type VaultAssetRecord,
} from "../../../src/services/validation";

const REQ = "@req:58d05ded-cc00-4a2f-b32a-6869d0902b06";

const LIVE = "abcdef12-2222-4333-8444-55555555aaaa";
const GONE = "9999fedc-8888-4777-8666-4444444bbbbb";
const DECLARED = "cccccccc-dddd-4eee-8fff-000000000abc";

interface Note {
  readonly path: string;
  readonly fm?: Record<string, unknown>;
  readonly body?: string;
}

/** A context: the notes (frontmatter + body text) plus extra non-note files. */
function ctxOf(notes: readonly Note[], attachments: readonly string[] = []): CheckContext {
  const assets: VaultAssetRecord[] = notes.map((n) => ({
    path: n.path,
    frontmatter: n.fm ?? {},
  }));
  // The frontmatter is written INTO the note text (JSON is valid YAML flow):
  // the check reads it from the text, as both readers hand it over.
  const fmText = (fm: Record<string, unknown> | undefined): string =>
    Object.entries(fm ?? { x: 1 })
      .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
      .join("\n");
  const texts = new Map(notes.map((n) => [n.path, `---\n${fmText(n.fm)}\n---\n${n.body ?? ""}`]));
  return {
    assets,
    links: {
      listFiles: () => [...notes.map((n) => n.path), ...attachments],
      readMarkdown: async (p) => {
        const t = texts.get(p);
        if (t === undefined) throw new Error(`no ${p}`);
        return t;
      },
    },
  };
}

async function linksOf(ctx: CheckContext): Promise<Array<[string, string, string]>> {
  return (await brokenLinksCheck(ctx)).map((f) => [f.path ?? "", f.link ?? "", f.kind ?? ""]);
}

describe("broken-links check (RFC dc99ef69 step 2)", () => {
  it(`B1 ${REQ} a link to a uid no file carries is a finding naming the note, the link text and the kind`, async () => {
    const findings = await brokenLinksCheck(
      ctxOf([{ path: "a/src.md", body: `see [[${GONE}]] here` }]),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].path).toBe("a/src.md");
    expect(findings[0].link).toBe(GONE);
    expect(findings[0].kind).toBe("uuid");
    expect(findings[0].message).toContain(`[[${GONE}]]`);
  });

  it(`B2 ${REQ} links Obsidian opens are not findings — by name, by path suffix, any case, a .md tail on a name`, async () => {
    const notes: Note[] = [
      { path: `x/y/${LIVE}.md` },
      { path: "docs/guide/Intro.md" },
      {
        path: "a/src.md",
        body: [
          `[[${LIVE}]] [[${LIVE.toUpperCase()}]] [[${LIVE}.md]]`,
          "[[guide/Intro]] [[docs/guide/intro]] [[intro]]",
        ].join("\n"),
      },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([]);
  });

  it(`B20 ${REQ} a path link with a .md tail resolves; the same path to a missing note does not`, async () => {
    const notes: Note[] = [
      { path: "docs/guide/Intro.md" },
      { path: "a/src.md", body: "[[guide/Intro.md]] [[guide/Gone.md]]" },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([["a/src.md", "guide/Gone.md", "path"]]);
  });

  it(`B25 ${REQ} an anchor (heading or block) after an existing target is cut off — not a finding`, async () => {
    const notes: Note[] = [
      { path: `x/${LIVE}.md` },
      { path: "a/src.md", body: `[[${LIVE}#Heading]] [[${LIVE}#^blk1]]` },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([]);
  });

  it(`B26 ${REQ} an alias after an existing target is cut off, also the table-escaped \\| form — not a finding`, async () => {
    const notes: Note[] = [
      { path: `x/${LIVE}.md` },
      { path: "a/src.md", body: `[[${LIVE}|caption]]\n| [[${LIVE}\\|cap]] |` },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([]);
  });

  it(`B3 ${REQ} an attachment resolves by its full file name, extension included; without the extension it does not`, async () => {
    const ctx = ctxOf(
      [{ path: "a/src.md", body: "![[Pasted image 1.png]] ![[Pasted image 1]] ![[gone.pdf]]" }],
      ["files/Pasted image 1.png"],
    );
    expect(await linksOf(ctx)).toEqual([
      ["a/src.md", "Pasted image 1", "text"],
      ["a/src.md", "gone.pdf", "attachment"],
    ]);
  });

  it(`B4 ${REQ} a link inside a fenced code block (both fence lines included) is not a link`, async () => {
    const body = ["```js", `[[${GONE}]]`, "```", "after [[gone-after]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B16 ${REQ} a fence inside a quote (tildes) is a code block too`, async () => {
    const body = ["> ~~~", `> [[${GONE}]]`, "> ~~~", "after [[gone-after]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B17 ${REQ} a link inside an inline code span is not a link`, async () => {
    const body = `inline \`[[${GONE}]]\` code [[gone-after]]`;
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B18 ${REQ} a link inside a one-line HTML comment is not a link`, async () => {
    const body = [`<!-- [[${GONE}]] -->`, "after [[gone-after]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B23 ${REQ} a link inside a multi-line HTML comment is not a link; after the comment closes links count again`, async () => {
    const body = ["<!-- open", `[[${GONE}]]`, "close -->", "after [[gone-after]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B19 ${REQ} a link inside an Obsidian %% comment, one-line or multi-line, is not a link`, async () => {
    const body = [`%% [[${GONE}]] %%`, "%%", `[[${GONE}]]`, "%%", "after [[gone-after]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B5 ${REQ} a link to a heading or block of the same note is not a finding`, async () => {
    expect(await linksOf(ctxOf([{ path: "a/src.md", body: "[[#Heading]] [[#^blk]]" }]))).toEqual([]);
  });

  it(`B27 ${REQ} an empty target without an anchor is a finding of kind empty`, async () => {
    expect(await linksOf(ctxOf([{ path: "a/src.md", body: "[[|caption]]" }]))).toEqual([
      ["a/src.md", "|caption", "empty"],
    ]);
  });

  it(`B6 ${REQ} frontmatter: a whole-value link (string, list item, unquoted [[x]]) is checked; a link inside property prose is not`, async () => {
    const notes: Note[] = [
      { path: `x/${LIVE}.md` },
      {
        path: "a/src.md",
        fm: {
          exo__Asset_relates: [`[[${LIVE}]]`, `[[${GONE}]]`],
          exo__Asset_isDefinedBy: "[[!aiKnow]]",
          ems__Effort_parent: [["gone-parent"]],
          exo__Asset_label: `prose with [[${GONE}]] inside`,
        },
      },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([
      ["a/src.md", GONE, "uuid"],
      ["a/src.md", "!aiKnow", "bang"],
      ["a/src.md", "gone-parent", "text"],
    ]);
  });

  it(`B7 ${REQ} a uid declared by an asset whose file is named otherwise is broken, kind named-differently`, async () => {
    const notes: Note[] = [
      { path: "x/idx-media.md", fm: { exo__Asset_uid: DECLARED } },
      { path: "a/src.md", body: `[[${DECLARED}]]` },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([
      ["a/src.md", DECLARED, "named-differently"],
    ]);
  });

  it(`B8 ${REQ} a link to the label of an asset (not its file name) is broken, kind label`, async () => {
    const notes: Note[] = [
      { path: `x/${LIVE}.md`, fm: { exo__Asset_label: "Мой проект" } },
      { path: "a/src.md", body: "[[Мой проект]]" },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([["a/src.md", "Мой проект", "label"]]);
  });

  it(`B21 ${REQ} a link to an alias of an asset, any case, is broken, kind label`, async () => {
    const notes: Note[] = [
      { path: `x/${LIVE}.md`, fm: { aliases: ["alias one"] } },
      { path: "a/src.md", body: "[[ALIAS ONE]]" },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([["a/src.md", "ALIAS ONE", "label"]]);
  });

  it(`B22 ${REQ} a prefix__Name that is the label of an asset resolves as a class; one without a label is broken, kind prefix-name`, async () => {
    const notes: Note[] = [
      { path: `x/${GONE}.md`, fm: { exo__Asset_label: "flow__StageDone" } },
      { path: "a/src.md", body: "[[flow__StageDone]] [[ems__NoSuchClass]]" },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([["a/src.md", "ems__NoSuchClass", "prefix-name"]]);
  });

  it(`B9 ${REQ} kinds by form — truncated uid, path, bang, free text`, async () => {
    const body = "[[abcdef12]] [[abcdef12-2222]] [[some/where/gone]] [[!pmbok]] [[Нет такого]]";
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "abcdef12", "uuid-prefix"],
      ["a/src.md", "abcdef12-2222", "uuid-prefix"],
      ["a/src.md", "some/where/gone", "path"],
      ["a/src.md", "!pmbok", "bang"],
      ["a/src.md", "Нет такого", "text"],
    ]);
  });

  it(`B10 ${REQ} a path link resolves only by a whole trailing segment run, not by a substring`, async () => {
    const notes: Note[] = [
      { path: "deep/sub/target.md" },
      { path: "a/src.md", body: "[[sub/target]] [[b/target]] [[ub/target]]" },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([
      ["a/src.md", "b/target", "path"],
      ["a/src.md", "ub/target", "path"],
    ]);
  });

  it(`B11 ${REQ} findings come per occurrence, notes in path order, links in order of appearance (frontmatter first)`, async () => {
    const notes: Note[] = [
      { path: "z/last.md", body: `[[${GONE}]]` },
      { path: "a/first.md", fm: { exo__Asset_relates: "[[fm-gone]]" }, body: "[[b-one]] [[b-two]] [[b-one]]" },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([
      ["a/first.md", "fm-gone", "text"],
      ["a/first.md", "b-one", "text"],
      ["a/first.md", "b-two", "text"],
      ["a/first.md", "b-one", "text"],
      ["z/last.md", GONE, "uuid"],
    ]);
  });

  it(`B12 ${REQ} a link resolves only against files of THIS vault — a note that is not listed does not resolve it`, async () => {
    // The listing is the vault: a target outside it (another vault) is broken.
    const ctx = ctxOf([{ path: "a/src.md", body: `[[${LIVE}]]` }]);
    expect(await linksOf(ctx)).toEqual([["a/src.md", LIVE, "uuid"]]);
  });

  it(`B13 ${REQ} registered in the default registry and KNOWN_CHECK_IDS; enabled, it fails the run, and without a link source it errors instead of passing`, async () => {
    expect(KNOWN_CHECK_IDS.has(CHECK_ID_BROKEN_LINKS)).toBe(true);
    const runner = new VaultCheckRunner(createDefaultCheckRegistry());
    const red = await runner.runWithContext(
      ctxOf([{ path: "a/src.md", body: `[[${GONE}]]` }]),
      [CHECK_ID_BROKEN_LINKS],
    );
    expect(red.results.map((r) => [r.label, r.status, r.findings.length])).toEqual([
      ["broken-links", "fail", 1],
    ]);
    expect(red.ok).toBe(false);
    const green = await runner.runWithContext(ctxOf([{ path: "a/src.md", body: "no links" }]), [
      CHECK_ID_BROKEN_LINKS,
    ]);
    expect(green.results[0].status).toBe("pass");
    const noSource = await runner.runWithContext({ assets: [] }, [CHECK_ID_BROKEN_LINKS]);
    expect(noSource.results[0].status).toBe("error");
    expect(noSource.ok).toBe(false);
  });

  it(`B14 ${REQ} frontmatter and body are read from the note text (not from ctx.assets), for every note of the listing`, async () => {
    const ctx: CheckContext = {
      assets: [],
      links: {
        listFiles: () => ["a/plain.md", "a/fm.md"],
        readMarkdown: async (p) =>
          p === "a/plain.md"
            ? "no frontmatter [[gone-plain]]"
            : `---\nexo__Asset_relates: "[[in-fm-text]]"\n---\nbody [[gone-body]]`,
      },
    };
    expect(await linksOf(ctx)).toEqual([
      ["a/fm.md", "in-fm-text", "text"],
      ["a/fm.md", "gone-body", "text"],
      ["a/plain.md", "gone-plain", "text"],
    ]);
  });

  it(`B15 ${REQ} bodyWikilinks keeps links after a closed comment and an inline code span; frontmatterWikilinks takes a whole string and list items`, () => {
    expect(bodyWikilinks("`c` [[a]] <!-- x --> [[b]] %%y%% [[c]]")).toEqual(["a", "b", "c"]);
    expect(frontmatterWikilinks({ k: " [[t]] ", l: ["[[u]]", "no"], n: 5 })).toEqual([
      { key: "k", link: "t" },
      { key: "l", link: "u" },
    ]);
  });

  it(`B24 ${REQ} frontmatterWikilinks takes the unquoted [[x]] form (YAML [["x"]])`, () => {
    expect(frontmatterWikilinks({ m: [["v"]], o: [["a", "b"]] })).toEqual([{ key: "m", link: "v" }]);
  });

  it(`B28 ${REQ} a fence of the other character does not close a block (~~~ inside \`\`\`)`, async () => {
    const body = ["```", "~~~", `[[${GONE}]]`, "```", "after [[gone-after]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B29 ${REQ} a shorter fence does not close a longer one (\`\`\` inside \`\`\`\`)`, async () => {
    const body = ["````", "```", `[[${GONE}]]`, "````", "after [[gone-after]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B30 ${REQ} two backticks are not a fence — the lines after them are not code`, async () => {
    const body = ["``", "[[gone-after]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B33 ${REQ} a fence with an info string does not close an open block (CommonMark)`, async () => {
    const body = ["```python", `[[${GONE}]]`, "```bash", `[[${GONE}]]`, "```", "after [[gone-after]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B31 ${REQ} the prefix-name kind needs the whole target to be prefix__Name`, async () => {
    const body = "[[x ems__Y]]";
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "x ems__Y", "text"],
    ]);
  });

  it(`B32 ${REQ} the uuid-prefix kind needs the whole target to be a uid prefix`, async () => {
    const body = "[[abcdef12zz]]";
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "abcdef12zz", "text"],
    ]);
  });

  it(`B34 ${REQ} %% and <!-- inside inline code are text, not comment openers — the links after them count`, async () => {
    const body = ["use `%%` and `<!--` in code", "then [[gone-a]]", "`${v%%x}` [[gone-b]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-a", "text"],
      ["a/src.md", "gone-b", "text"],
    ]);
  });

  it(`B35 ${REQ} a link after the closing --> or %% on the same line counts; one before it does not`, async () => {
    const body = ["<!-- open", "[[in-c]] end --> see [[gone-a]]", "%% open", "[[in-p]] end %% see [[gone-b]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-a", "text"],
      ["a/src.md", "gone-b", "text"],
    ]);
  });

  it(`B36 ${REQ} two comments on one line: a link inside the second is not a link`, async () => {
    const body = "<!-- a --> [[gone-a]] <!-- b [[in-b]] --> %% [[in-p]] %%";
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-a", "text"],
    ]);
  });

  it(`B37 ${REQ} a note with a leading BOM: its frontmatter is frontmatter (a whole-value link once, prose not a link)`, async () => {
    const ctx: CheckContext = {
      assets: [],
      links: {
        listFiles: () => ["a/bom.md"],
        readMarkdown: async () =>
          `\uFEFF---\nexo__Asset_relates: "[[gone-fm]]"\nexo__Asset_label: "prose [[in-prose]]"\n---\nbody`,
      },
    };
    expect(await linksOf(ctx)).toEqual([["a/bom.md", "gone-fm", "text"]]);
  });

  it(`B38 ${REQ} inline code is found as in CommonMark — a run of n backticks closes only on a run of exactly n`, async () => {
    const body = [
      "`exo__Instance_class:`8619c4fc`` (note) + `rdfs__subClassOf:[[6bca6f8d|exo__LayoutBlock]]`",
      "`a``[[in-span]]` then [[gone-after]]",
    ].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B39 ${REQ} a backtick run with no closing run is literal text — the links after it count`, async () => {
    const body = "``[[gone-a]]` z [[gone-b]]";
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-a", "text"],
      ["a/src.md", "gone-b", "text"],
    ]);
  });

  it(`B40 ${REQ} a fence inside an open %% comment is not a fence`, async () => {
    const body = ["%%", "```", "%%", "[[gone-after]]"].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B41 ${REQ} a single % does not close a %% comment`, async () => {
    const body = "%% a % [[in-c]] %% [[gone-after]]";
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B42 ${REQ} %%% closes a %% comment with its first two characters; the third % is text`, async () => {
    const body = "%% a %%% [[gone-after]]";
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B43 ${REQ} frontmatter with a duplicated key is still read (last wins) — its links are checked`, async () => {
    const ctx: CheckContext = {
      assets: [],
      links: {
        listFiles: () => ["a/dup.md"],
        readMarkdown: async () => `---\na: 1\na: 2\nexo__Asset_relates: "[[gone-dup]]"\n---\nbody`,
      },
    };
    expect(await linksOf(ctx)).toEqual([["a/dup.md", "gone-dup", "text"]]);
  });

  it(`B44 ${REQ} an opening run longer than one backtick keeps the single backticks inside its span`, async () => {
    const body = "`` a ` [[in-span]] `` [[gone-after]]";
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B45 ${REQ} an escaped backtick does not open inline code`, async () => {
    const body = "\\`not code [[gone-a]] `in code [[in-span]]`";
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-a", "text"],
    ]);
  });

  it(`B46 ${REQ} an escaped backslash before a backtick is a literal backslash — the backtick opens inline code`, async () => {
    const body = "\\\\`code [[in-span]]` [[gone-after]]";
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });
});

/**
 * req 67c285cf (founder decision 04.12.2026): the values of the frontmatter key
 * `exo__AssetSpace_providesNamespace` are not judged — the assetspace registry
 * describes every assetspace, the provided ontology of an unmounted one does not
 * open by construction. Exactly that key: other keys of the same descriptor,
 * its body links, look-alike keys are still judged. Mutants BM21–BM28.
 */
describe("broken-links: exo__AssetSpace_providesNamespace is not judged (req 67c285cf)", () => {
  const REQ_PN = "@req:67c285cf-48ef-498d-bd05-43aa28e8c29d";
  const PN = "exo__AssetSpace_providesNamespace";
  const ONTO = "7215c5a4-0000-4000-8000-00000000aaaa";
  const ONTO2 = "7215c5a4-0000-4000-8000-00000000bbbb";
  const ONTO3 = "7215c5a4-0000-4000-8000-00000000cccc";
  const DESC = "registry/descriptor.md";
  const descFm = (extra: Record<string, unknown>): Record<string, unknown> => ({
    exo__Instance_class: ["[[73bd00e4-ccc0-4f3f-b20d-c4388c4588fb]]"],
    exo__Asset_label: "kitelev/exoas-example",
    ...extra,
  });

  it(`B47 ${REQ_PN} a providesNamespace link to an ontology this vault lacks is not a finding — string, list and unquoted forms`, async () => {
    const ctx: CheckContext = {
      assets: [],
      links: {
        listFiles: () => [DESC, "registry/list.md", "registry/bare.md"],
        readMarkdown: async (p) =>
          p === DESC
            ? `---\n${PN}: "[[${ONTO}|lit]]"\n---\nbody`
            : p === "registry/list.md"
              ? `---\n${PN}:\n  - "[[${ONTO2}]]"\n  - "[[${ONTO3}|period]]"\n---\nbody`
              : `---\n${PN}: [[${ONTO}]]\n---\nbody`,
      },
    };
    expect(await linksOf(ctx)).toEqual([]);
  });

  it(`B48 ${REQ_PN} the same link form under another key of the same descriptor is still a finding`, async () => {
    const notes: Note[] = [
      {
        path: DESC,
        fm: descFm({
          [PN]: `[[${ONTO}]]`,
          exo__AssetSpace_dependsOn: `[[${ONTO2}]]`,
          ems__Effort_parent: `[[${ONTO3}]]`,
        }),
      },
    ];
    const findings = await brokenLinksCheck(ctxOf(notes));
    expect(findings.map((f) => [f.path, f.link, f.kind])).toEqual([
      [DESC, "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb", "uuid"],
      [DESC, ONTO2, "uuid"],
      [DESC, ONTO3, "uuid"],
    ]);
    expect(findings[1].message).toContain("frontmatter exo__AssetSpace_dependsOn");
    expect(findings[2].message).toContain("frontmatter ems__Effort_parent");
  });

  it(`B49 ${REQ_PN} a body link of the descriptor to the same missing ontology is still a finding`, async () => {
    const notes: Note[] = [{ path: DESC, fm: { [PN]: `[[${ONTO}]]` }, body: `provides [[${ONTO}]]` }];
    const findings = await brokenLinksCheck(ctxOf(notes));
    expect(findings.map((f) => [f.path, f.link, f.kind])).toEqual([[DESC, ONTO, "uuid"]]);
    expect(findings[0].message).toContain("in body");
  });

  it(`B50 ${REQ_PN} the key is matched by exact name — a differently cased key is still judged`, async () => {
    const notes: Note[] = [{ path: DESC, fm: { [PN.toLowerCase()]: `[[${ONTO}]]` } }];
    expect(await linksOf(ctxOf(notes))).toEqual([[DESC, ONTO, "uuid"]]);
  });

  it(`B51 ${REQ_PN} the key is matched by exact name — a key that only starts with it is still judged`, async () => {
    const notes: Note[] = [{ path: DESC, fm: { [`${PN}Of`]: `[[${ONTO}]]` } }];
    expect(await linksOf(ctxOf(notes))).toEqual([[DESC, ONTO, "uuid"]]);
  });
  it(`B52 ${REQ_PN} the key is matched by exact name — another key with the same ending is still judged`, async () => {
    const notes: Note[] = [{ path: DESC, fm: { exo__Ontology_providesNamespace: `[[${ONTO}]]` } }];
    expect(await linksOf(ctxOf(notes))).toEqual([[DESC, ONTO, "uuid"]]);
  });

  it(`B53 ${REQ_PN} the exclusion is by key, not by target — another key of the descriptor to the same ontology is still a finding`, async () => {
    const notes: Note[] = [
      { path: DESC, fm: { [PN]: `[[${ONTO}]]`, exo__AssetSpace_dependsOn: `[[${ONTO}]]` } },
    ];
    const findings = await brokenLinksCheck(ctxOf(notes));
    expect(findings.map((f) => [f.path, f.link, f.kind])).toEqual([[DESC, ONTO, "uuid"]]);
    expect(findings[0].message).toContain("frontmatter exo__AssetSpace_dependsOn");
  });
});
