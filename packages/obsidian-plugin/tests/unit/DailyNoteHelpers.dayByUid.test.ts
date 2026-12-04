/**
 * Day of a daily note via a link to a day named by its uid
 * (req 3cee8afe-6fc7-4178-977c-89682a004386; RFC dc99ef69 R1).
 *
 * `pn__DailyNote_day` may hold the date (`[[YYYY-MM-DD]]`, unchanged) or a
 * link to a `period__Day` file named `<uid>.md`; the date then comes from the
 * day's `period__Day_date`. The day's label is not a source. Anything that
 * gives no date falls back to the note's basename.
 *
 * The suite drives the helper AND the three production entry points
 * (collectDayEfforts, DailyTasksRenderer, DailyNavigationRenderer) over a
 * small in-memory vault whose adapter resolves links by basename, as
 * Obsidian does for `[[<uid>]]`.
 */
import { TFile } from "obsidian";
import { IVaultAdapter, MetadataExtractor } from "@kitelev/exocortex-core";
import { DailyNoteHelpers } from "../../src/presentation/renderers/helpers/DailyNoteHelpers";
import { collectDayEfforts } from "../../src/presentation/renderers/helpers/DailyEffortsCollector";
import { DailyNavigationRenderer } from "../../src/presentation/renderers/helpers/DailyNavigationRenderer";
import { setupDailyTasksRendererTest, createMockElement } from "./renderers/dailyTasks/DailyTasksRenderer.fixtures";

const DAILY = "[[b04e7a3e-6b49-4984-9f8d-b74e9f36818b]]";
const DAY_CLASS = "[[a298703f-3113-44fa-acf9-bc7d02d67040]]";
const U1 = "11111111-aaaa-4bbb-8ccc-000000000001";
const U2 = "22222222-aaaa-4bbb-8ccc-000000000002";
const U3 = "33333333-aaaa-4bbb-8ccc-000000000003";

type Meta = Record<string, unknown>;

interface Vault {
  files: TFile[];
  meta: Map<string, Meta>;
  adapter: jest.Mocked<IVaultAdapter>;
  extractor: jest.Mocked<MetadataExtractor>;
  resolve: jest.Mock;
  frontmatter: jest.Mock;
}

function file(path: string): TFile {
  const name = path.split("/").pop() as string;
  return { path, name, basename: name.replace(/\.md$/, ""), parent: null } as unknown as TFile;
}

function vault(entries: Array<[string, Meta]>): Vault {
  const files = entries.map(([p]) => file(p));
  const meta = new Map(entries);
  // Obsidian resolves `[[name]]` by basename and `[[folder/name]]` by path suffix.
  const resolve = jest.fn(
    (link: string) =>
      files.find((f) => f.basename === link || f.path === `${link}.md` || f.path.endsWith(`/${link}.md`)) ?? null,
  );
  const frontmatter = jest.fn((f: TFile) => meta.get(f.path) ?? null);
  const adapter = {
    getAllFiles: jest.fn(() => files),
    getFirstLinkpathDest: resolve,
    getFrontmatter: frontmatter,
  } as unknown as jest.Mocked<IVaultAdapter>;
  const extractor = {
    extractMetadata: jest.fn((f: TFile) => meta.get(f.path) ?? {}),
    extractInstanceClass: jest.fn((m: Meta) => (m.exo__Instance_class as string | undefined) ?? null),
  } as unknown as jest.Mocked<MetadataExtractor>;
  return { files, meta, adapter, extractor, resolve, frontmatter };
}

const day = (date: unknown, label = "2026-11-02"): Meta => ({
  exo__Instance_class: DAY_CLASS,
  exo__Asset_label: label,
  ...(date === undefined ? {} : { period__Day_date: date }),
});
const note = (value: unknown): Meta => ({ exo__Instance_class: DAILY, pn__DailyNote_day: value });

function dayOf(v: Vault, path: string): string | null {
  const f = v.files.find((x) => x.path === path) as TFile;
  return DailyNoteHelpers.extractDailyNoteInfo(f, v.extractor, undefined, v.adapter).day;
}

describe("DailyNoteHelpers — day via a day-uid link (req 3cee8afe)", () => {
  it("D1 @req:3cee8afe-6fc7-4178-977c-89682a004386 date form is read as before and the link is not resolved", () => {
    const v = vault([["notes/n.md", note("[[2025-10-15]]")], ["notes/plain.md", note("2025-10-16")]]);
    expect(dayOf(v, "notes/n.md")).toBe("2025-10-15");
    expect(dayOf(v, "notes/plain.md")).toBe("2025-10-16");
    expect(v.resolve).not.toHaveBeenCalled();
  });

  it("D2 @req:3cee8afe-6fc7-4178-977c-89682a004386 [[uid]] gives the day's period__Day_date", () => {
    const v = vault([[`days/${U2}.md`, day("2026-11-02")], ["notes/n.md", note(`[[${U2}]]`)]]);
    expect(dayOf(v, "notes/n.md")).toBe("2026-11-02");
    expect(v.resolve).toHaveBeenCalledWith(U2, "notes/n.md");
  });

  it("D3 @req:3cee8afe-6fc7-4178-977c-89682a004386 [[uid|alias]] gives the day's period__Day_date", () => {
    const v = vault([[`days/${U2}.md`, day("2026-11-02")], ["notes/n.md", note(`[[${U2}|2026-11-02]]`)]]);
    expect(dayOf(v, "notes/n.md")).toBe("2026-11-02");
  });

  it("D4 @req:3cee8afe-6fc7-4178-977c-89682a004386 period__Day_date parsed by YAML as a Date gives its calendar day", () => {
    const v = vault([
      [`days/${U2}.md`, day(new Date(Date.UTC(2026, 10, 2)))],
      ["notes/n.md", note(`[[${U2}]]`)],
    ]);
    expect(dayOf(v, "notes/n.md")).toBe("2026-11-02");
  });

  it.each([
    ["no day file", [] as Array<[string, Meta]>],
    ["day without period__Day_date", [[`days/${U2}.md`, day(undefined)]] as Array<[string, Meta]>],
    ["period__Day_date not a date", [[`days/${U2}.md`, day("скоро")]] as Array<[string, Meta]>],
    ["date-like label only", [[`days/${U2}.md`, day(undefined, "2026-11-02")]] as Array<[string, Meta]>],
  ])("D5 @req:3cee8afe-6fc7-4178-977c-89682a004386 %s ⇒ basename fallback", (_name, dayEntries) => {
    const v = vault([...dayEntries, ["notes/2026-05-17 Note.md", note(`[[${U2}]]`)]]);
    expect(dayOf(v, "notes/2026-05-17 Note.md")).toBe("2026-05-17");
  });

  it("D6 @req:3cee8afe-6fc7-4178-977c-89682a004386 no date by link and none in the basename ⇒ no day", () => {
    const v = vault([["notes/daily.md", note(`[[${U2}]]`)]]);
    expect(dayOf(v, "notes/daily.md")).toBeNull();
  });

  it("D7 @req:3cee8afe-6fc7-4178-977c-89682a004386 the day's label never wins over period__Day_date", () => {
    const v = vault([[`days/${U2}.md`, day("2026-11-02", "2026-11-09")], ["notes/n.md", note(`[[${U2}]]`)]]);
    expect(dayOf(v, "notes/n.md")).toBe("2026-11-02");
  });
});

describe("Day-uid link — value forms (req 3cee8afe)", () => {
  it("D8 @req:3cee8afe-6fc7-4178-977c-89682a004386 [[uid#heading]] resolves the uid, not the anchor", () => {
    const v = vault([[`days/${U2}.md`, day("2026-11-02")], ["notes/n.md", note(`[[${U2}#Утро]]`)]]);
    expect(dayOf(v, "notes/n.md")).toBe("2026-11-02");
    expect(v.resolve).toHaveBeenCalledWith(U2, "notes/n.md");
  });

  it("D9 @req:3cee8afe-6fc7-4178-977c-89682a004386 [[folder/uid]] is resolved as a link, not taken as the day", () => {
    const v = vault([[`days/${U2}.md`, day("2026-11-02")], ["notes/daily.md", note(`[[days/${U2}]]`)]]);
    expect(dayOf(v, "notes/daily.md")).toBe("2026-11-02");
  });

  it("D10 @req:3cee8afe-6fc7-4178-977c-89682a004386 a date-prefixed non-date target is a link, not a date", () => {
    const v = vault([["notes/2026-05-17 Note.md", note("[[2025-10-15 Встреча]]")]]);
    expect(dayOf(v, "notes/2026-05-17 Note.md")).toBe("2026-05-17");
  });

  it.each([
    ["one-element list", ["2026-11-02"], "2026-11-02"],
    ["padded string", " 2026-11-02 ", "2026-11-02"],
    ["two-element list", ["2026-11-02", "2026-11-03"], "2026-05-17"],
    ["date-time string", "2026-11-02T10:00", "2026-05-17"],
    ["number", 20261102, "2026-05-17"],
  ])("D11 @req:3cee8afe-6fc7-4178-977c-89682a004386 period__Day_date as %s", (_name, value, expected) => {
    const v = vault([[`days/${U2}.md`, day(value)], ["notes/2026-05-17 Note.md", note(`[[${U2}]]`)]]);
    expect(dayOf(v, "notes/2026-05-17 Note.md")).toBe(expected);
  });

  it("D12 @req:3cee8afe-6fc7-4178-977c-89682a004386 a YAML Date gives its UTC calendar day even where the local day differs", () => {
    // jest hands the suite a COPY of process.env, so setting TZ here would not
    // reach Date. Instead the local-calendar getters report the previous day,
    // as they do west of UTC for a UTC-midnight value.
    const spies = [
      jest.spyOn(Date.prototype, "getFullYear").mockReturnValue(2026),
      jest.spyOn(Date.prototype, "getMonth").mockReturnValue(10),
      jest.spyOn(Date.prototype, "getDate").mockReturnValue(1),
    ];
    try {
      const v = vault([
        [`days/${U2}.md`, day(new Date(Date.UTC(2026, 10, 2)))],
        ["notes/n.md", note(`[[${U2}]]`)],
      ]);
      expect(dayOf(v, "notes/n.md")).toBe("2026-11-02");
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});

describe("Daily-note entry points read the day via a day-uid link (req 3cee8afe)", () => {
  it("E1 @req:3cee8afe-6fc7-4178-977c-89682a004386 collectDayEfforts gathers the efforts of the uid-day", () => {
    const v = vault([
      [`days/${U2}.md`, day("2026-11-02")],
      ["notes/daily.md", note(`[[${U2}]]`)],
      ["tasks/t.md", { exo__Instance_class: "[[ems__Task]]", ems__Effort_startTimestamp: "2026-11-02T10:00:00" }],
      ["tasks/other.md", { exo__Instance_class: "[[ems__Task]]", ems__Effort_startTimestamp: "2026-11-05T10:00:00" }],
    ]);
    const efforts = collectDayEfforts(v.files[1], v.adapter, v.extractor);
    expect(efforts?.map((e) => e.path)).toEqual(["tasks/t.md"]);
  });

  it("E2 @req:3cee8afe-6fc7-4178-977c-89682a004386 DailyTasksRenderer looks up the tasks of the uid-day", async () => {
    const ctx = setupDailyTasksRendererTest();
    const v = vault([[`days/${U2}.md`, day("2026-11-02")], ["notes/daily.md", note(`[[${U2}]]`)]]);
    ctx.mockMetadataExtractor.extractMetadata.mockImplementation((f) => (f ? v.meta.get(f.path) : undefined) ?? {});
    ctx.mockMetadataExtractor.extractInstanceClass.mockImplementation(
      (m: Meta) => (m.exo__Instance_class as string | undefined) ?? null,
    );
    ctx.mockVaultAdapter.getAllFiles.mockReturnValue(v.files);
    ctx.mockVaultAdapter.getFirstLinkpathDest.mockImplementation(v.resolve);
    ctx.mockVaultAdapter.getFrontmatter.mockImplementation(v.frontmatter);

    await ctx.renderer.render(createMockElement(), v.files[1]);

    expect(ctx.mockLogger.debug).toHaveBeenCalledWith("No tasks found for day: 2026-11-02");
  });

  it("E3 @req:3cee8afe-6fc7-4178-977c-89682a004386 navigation ← → links notes whose days are uid-days", () => {
    const v = vault([
      [`days/${U1}.md`, day("2026-11-01", "2026-11-01")],
      [`days/${U2}.md`, day("2026-11-02")],
      [`days/${U3}.md`, day("2026-11-03", "2026-11-03")],
      ["notes/a.md", note(`[[${U1}]]`)],
      ["notes/b.md", note(`[[${U2}|2026-11-02]]`)],
      ["notes/c.md", note(`[[${U3}]]`)],
    ]);
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const app = { workspace: { openLinkText: jest.fn() } };
    const renderer = new DailyNavigationRenderer(app as never, v.adapter, v.extractor, logger);
    const el = document.createElement("div");
    installCreateHelpers(el);

    renderer.render(el, v.files[4]);

    const prev = el.querySelector(".exocortex-nav-prev a.internal-link");
    const next = el.querySelector(".exocortex-nav-next a.internal-link");
    expect(prev?.getAttribute("data-href")).toBe("notes/a.md");
    expect(next?.getAttribute("data-href")).toBe("notes/c.md");
  });
});

// Minimal Obsidian DOM helpers (createDiv / createSpan / createEl) for jsdom.
function installCreateHelpers(target: HTMLElement): void {
  const make = (tag: string, parent: HTMLElement, options?: { cls?: string; text?: string; attr?: Record<string, string> }) => {
    const child = document.createElement(tag);
    if (options?.cls) child.className = options.cls;
    if (options?.text) child.textContent = options.text;
    if (options?.attr) for (const [k, val] of Object.entries(options.attr)) child.setAttribute(k, val);
    installCreateHelpers(child);
    (parent as unknown as Node).appendChild(child as unknown as Node);
    return child;
  };
  const t = target as HTMLElement & Record<string, unknown>;
  t.createDiv = (o?: { cls?: string }) => make("div", target, o);
  t.createSpan = (o?: { cls?: string; text?: string }) => make("span", target, o);
  t.createEl = (tag: string, o?: { cls?: string; text?: string; attr?: Record<string, string> }) => make(tag, target, o);
}
