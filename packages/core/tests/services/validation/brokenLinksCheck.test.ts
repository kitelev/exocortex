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
  const texts = new Map(notes.map((n) => [n.path, `---\nx: 1\n---\n${n.body ?? ""}`]));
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

  it(`B2 ${REQ} links Obsidian opens are not findings — by name, by path suffix, with anchor and alias, any case, .md tail`, async () => {
    const notes: Note[] = [
      { path: `x/y/${LIVE}.md` },
      { path: "docs/guide/Intro.md" },
      {
        path: "a/src.md",
        body: [
          `[[${LIVE}]] [[${LIVE.toUpperCase()}]] [[${LIVE}.md]]`,
          `[[${LIVE}#Heading]] [[${LIVE}#^blk1]] [[${LIVE}|caption]]`,
          `| [[${LIVE}\\|cap]] |`,
          "[[guide/Intro]] [[docs/guide/intro]] [[intro]]",
        ].join("\n"),
      },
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

  it(`B4 ${REQ} links inside fenced code, inline code and comments are not links`, async () => {
    const body = [
      "```",
      `[[${GONE}]]`,
      "```",
      "> ~~~",
      `> [[${GONE}]]`,
      "> ~~~",
      `inline \`[[${GONE}]]\` code`,
      `<!-- [[${GONE}]] -->`,
      "<!-- open",
      `[[${GONE}]]`,
      "close -->",
      `%% [[${GONE}]] %%`,
      "%%",
      `[[${GONE}]]`,
      "%%",
      "after [[gone-after]]",
    ].join("\n");
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
      ["a/src.md", "gone-after", "text"],
    ]);
  });

  it(`B5 ${REQ} a link to a heading or block of the same note is not a finding; an empty target without an anchor is`, async () => {
    const body = "[[#Heading]] [[#^blk]] [[|caption]]";
    expect(await linksOf(ctxOf([{ path: "a/src.md", body }]))).toEqual([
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

  it(`B8 ${REQ} a label or alias of an asset is broken (kind label); a prefix__Name label resolves as a class`, async () => {
    const notes: Note[] = [
      {
        path: `x/${LIVE}.md`,
        fm: { exo__Asset_label: "Мой проект", aliases: ["alias one"] },
      },
      { path: `x/${GONE}.md`, fm: { exo__Asset_label: "flow__StageDone" } },
      {
        path: "a/src.md",
        body: "[[Мой проект]] [[ALIAS ONE]] [[flow__StageDone]] [[ems__NoSuchClass]]",
      },
    ];
    expect(await linksOf(ctxOf(notes))).toEqual([
      ["a/src.md", "Мой проект", "label"],
      ["a/src.md", "ALIAS ONE", "label"],
      ["a/src.md", "ems__NoSuchClass", "prefix-name"],
    ]);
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

  it(`B14 ${REQ} body extraction skips the frontmatter block and reads every note of the listing, not only assets with frontmatter`, async () => {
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
      ["a/fm.md", "gone-body", "text"],
      ["a/plain.md", "gone-plain", "text"],
    ]);
  });

  it(`B15 ${REQ} bodyWikilinks keeps a link after a closed comment and an inline code span on the same line`, () => {
    expect(bodyWikilinks("`c` [[a]] <!-- x --> [[b]] %%y%% [[c]]")).toEqual(["a", "b", "c"]);
    expect(frontmatterWikilinks({ k: " [[t]] ", l: ["[[u]]", "no"], m: [["v"]], n: 5 })).toEqual([
      { key: "k", link: "t" },
      { key: "l", link: "u" },
      { key: "m", link: "v" },
    ]);
  });
});
