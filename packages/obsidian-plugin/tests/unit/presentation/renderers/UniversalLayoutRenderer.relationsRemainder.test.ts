/**
 * The Relations table below a coexisting Layout (RFC 40ac205a phase 1, req
 * 48009c63-78fa-402b-80f2-c7782b4994ee) at the page level:
 *
 *   P4  the full page render draws the remainder — without the assets the
 *       Layout's backlinks block shows; the AreaTree keeps every relation;
 *   P5  the incremental re-render of the Relations section draws the SAME
 *       remainder (a property edit of the open asset must not bring the
 *       block's rows back below the blocks);
 *   P6a/P6b  when the blocks took every relation the Relations section stays
 *       empty with «No other related assets» (not «No related assets yet»,
 *       which would contradict the rows above) — in the full render (an
 *       asset with no relations keeps the plain empty state) and in the
 *       incremental one;
 *   P9  the groups a query-table block binds to $currentAsset leave the
 *       remainder — the query text read through the renderer's own body
 *       resolver (the production path);
 *   P7  the incremental re-render uses the Layout of the last full render (the
 *       blocks on the page), not one re-resolved from a frontmatter that has
 *       changed since;
 *   P12 with the Layout renderer off the page draws no Layout, so the full and
 *       the incremental render both draw every relation.
 *
 * revert-verify: `UniversalLayoutRenderer.relationsRemainder.spec.json`.
 */
import "reflect-metadata";
import { container } from "tsyringe";
import {
  DI_TOKENS,
  registerCoreServices,
  resetContainer,
  LayoutSelector,
  type Layout,
  type LayoutBlock,
} from "@kitelev/exocortex-core";
import { TFile } from "obsidian";
import { UniversalLayoutRenderer } from "../../../../src/presentation/renderers/UniversalLayoutRenderer";
import { RELATIONS_ALL_SHOWN_TEXT } from "../../../../src/presentation/renderers/layout/RelationsRenderer";
import { LayoutSection } from "../../../../src/application/services/PropertyDependencyResolver";
import type { ExocortexSettings } from "../../../../src/domain/settings/ExocortexSettings";

const REQ = "@req:48009c63-78fa-402b-80f2-c7782b4994ee";

function enhance(el: HTMLElement): HTMLElement {
  const any = el as unknown as Record<string, unknown>;
  any.setAttr = (k: string, v: string) => el.setAttribute(k, v);
  any.createDiv = (options?: {
    cls?: string;
    attr?: Record<string, string>;
    text?: string;
  }) => {
    const child = document.createElement("div");
    if (options?.cls) child.className = options.cls;
    if (options?.text) child.textContent = options.text;
    for (const [k, v] of Object.entries(options?.attr ?? {}))
      child.setAttribute(k, v);
    el.appendChild(child as unknown as Node);
    return enhance(child);
  };
  any.createEl = (tag: string) => {
    const child = document.createElement(tag);
    el.appendChild(child as unknown as Node);
    return enhance(child);
  };
  any.addClass = (c: string) => el.classList.add(c);
  any.empty = () => {
    el.innerHTML = "";
  };
  return el;
}

const tasksBlock = {
  kind: "backlinks-table",
  uid: "block-tasks",
  title: "Tasks",
  collapsed: false,
  layoutRef: "layout-goal",
  order: 1,
  sourcePath: "block-tasks.md",
  rowClass: "ems__Task",
  referencingProperty: "ems__Effort_parent",
  columns: ["exo__Asset_label"],
  sortBy: null,
  sortOrder: "asc",
  limit: null,
  showArchived: false,
} as LayoutBlock;

const goalLayout: Layout = {
  uid: "layout-goal",
  label: "Goal",
  targetClass: "demo__Goal",
  blocks: ["block-tasks"],
  priority: 0,
  coexistsWithDefault: true,
  sourcePath: "layout-goal.md",
};

const QUERY_UID = "c9d0e1f2-0001-4c00-8c00-00000000a0e1";
const queryBlock = {
  kind: "query-table",
  uid: "block-query",
  title: "Tasks by contribution",
  collapsed: false,
  layoutRef: "layout-goal",
  order: 2,
  sourcePath: "block-query.md",
  query: QUERY_UID,
  limit: 50,
  emptyText: "",
} as LayoutBlock;
const QUERY_FILE = new (TFile as unknown as new (p: string) => TFile)(
  `queries/${QUERY_UID}.md`,
);
const QUERY_NOTE = `---
exo__Asset_uid: ${QUERY_UID}
---
\`\`\`sparql
PREFIX demo: <https://exocortex.my/ontology/demo#>
SELECT ?task WHERE {
  ?c demo:Contribution_objective $currentAsset .
  ?c demo:Contribution_effort ?task .
}
\`\`\`
`;
const CONTRIBUTION = {
  path: "contributions/c1.md",
  file: { path: "contributions/c1.md", basename: "c1" },
  title: "Contribution",
  metadata: {
    exo__Asset_uid: "c1",
    exo__Instance_class: "[[demo__Contribution]]",
  },
  propertyName: "demo__Contribution_objective",
  isBodyLink: false,
  created: 0,
  modified: 0,
};

const TASK = {
  path: "tasks/t1.md",
  file: { path: "tasks/t1.md", basename: "t1" },
  title: "Task",
  metadata: { exo__Asset_uid: "t1", exo__Instance_class: "[[ems__Task]]" },
  propertyName: "ems__Effort_parent",
  isBodyLink: false,
  created: 0,
  modified: 0,
};
const NOTE = {
  path: "notes/n1.md",
  file: { path: "notes/n1.md", basename: "n1" },
  title: "Note",
  metadata: { exo__Asset_uid: "n1", exo__Instance_class: "[[demo__Note]]" },
  propertyName: "exo__Asset_relates",
  isBodyLink: false,
  created: 0,
  modified: 0,
};

describe("UniversalLayoutRenderer — the Relations table below a coexisting Layout (req 48009c63)", () => {
  let mockApp: any;
  let mockVaultAdapter: any;

  beforeEach(() => {
    resetContainer();
    mockApp = {
      vault: {
        getMarkdownFiles: jest.fn().mockReturnValue([QUERY_FILE]),
        getAbstractFileByPath: jest.fn((path: string) =>
          path === QUERY_FILE.path ? QUERY_FILE : null,
        ),
        cachedRead: jest.fn(async () => QUERY_NOTE),
      },
      metadataCache: {
        getFileCache: jest.fn((file: { path: string }) =>
          file?.path === QUERY_FILE.path
            ? { frontmatter: { exo__Asset_uid: QUERY_UID } }
            : { frontmatter: { exo__Instance_class: ["[[demo__Goal]]"] } },
        ),
        getFirstLinkpathDest: jest.fn(),
      },
      workspace: {
        getActiveFile: jest
          .fn()
          .mockReturnValue({ path: "goals/g.md", basename: "g" }),
        openLinkText: jest.fn(),
      },
    };
    mockVaultAdapter = {
      getAllFiles: jest.fn().mockReturnValue([]),
      getFrontmatter: jest.fn().mockReturnValue({}),
    };
    container.register(DI_TOKENS.IVaultAdapter, { useValue: mockVaultAdapter });
    container.register(DI_TOKENS.ILogger, {
      useValue: {
        info: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
      },
    });
    registerCoreServices();
  });

  afterEach(() => resetContainer());

  function build(
    relations: unknown[],
    withQueryBlock = false,
    enableExoLayoutRenderer = true,
  ) {
    const blocks = withQueryBlock ? [tasksBlock, queryBlock] : [tasksBlock];
    const layout: Layout = { ...goalLayout, blocks: blocks.map((b) => b.uid) };
    const renderer = new UniversalLayoutRenderer(
      mockApp,
      { enableExoLayoutRenderer } as ExocortexSettings,
      { saveSettings: jest.fn() } as never,
      mockVaultAdapter,
      {
        layoutSelector: new LayoutSelector({ all: [layout] }),
        exoLayoutRepository: {
          getSnapshot: () => ({
            layouts: [layout],
            blocks,
            blocksByUid: new Map(blocks.map((b) => [b.uid, b])),
            blocksByLabel: new Map(),
          }),
        } as never,
        // P9 reads the query through the renderer's own resolver (production).
        ...(withQueryBlock ? {} : { queryBody: async () => null }),
      },
    );
    const internals = renderer as any;
    internals.dailyNavRenderer = { render: jest.fn() };
    internals.dailyTasksRenderer = {
      render: jest.fn().mockResolvedValue(undefined),
    };
    internals.buttonGroupsBuilder = { build: jest.fn().mockResolvedValue([]) };
    const relationsRenderer = {
      getAssetRelations: jest.fn().mockResolvedValue(relations),
      render: jest.fn().mockResolvedValue(undefined),
    };
    const areaTreeRenderer = { render: jest.fn().mockResolvedValue(undefined) };
    internals.relationsRenderer = relationsRenderer;
    internals.areaTreeRenderer = areaTreeRenderer;
    // The incremental handler captured the original renderers at construction.
    internals.incrementalUpdateHandler.deps.relationsRenderer =
      relationsRenderer;
    internals.incrementalUpdateHandler.deps.areaTreeRenderer = areaTreeRenderer;
    internals.exoLayoutRenderer = {
      render: jest.fn().mockResolvedValue({ rendered: true, blockCount: 1 }),
      beginPage: jest.fn(() => 1),
    };
    return { renderer, relationsRenderer, areaTreeRenderer, internals };
  }

  const pathsOf = (call: unknown[] | undefined): string[] =>
    ((call?.[1] as { path: string }[] | undefined) ?? []).map((r) => r.path);

  async function incremental(b: ReturnType<typeof build>): Promise<void> {
    const root = enhance(document.createElement("div"));
    const section = document.createElement("div");
    section.className = "exocortex-assets-relations";
    root.appendChild(section as unknown as Node);
    await b.internals.incrementalUpdateHandler.updateSections(
      root,
      { path: "goals/g.md", basename: "g" },
      [LayoutSection.RELATIONS],
      {},
    );
  }

  it(`P4 ${REQ} the full render draws the remainder; the AreaTree keeps every relation`, async () => {
    const b = build([TASK, NOTE]);
    await b.renderer.render(
      "",
      enhance(document.createElement("div")),
      {} as never,
    );
    expect(b.relationsRenderer.render).toHaveBeenCalledTimes(1);
    expect(pathsOf(b.relationsRenderer.render.mock.calls[0])).toEqual([
      NOTE.path,
    ]);
    expect(pathsOf(b.areaTreeRenderer.render.mock.calls[0]?.slice(1))).toEqual([
      TASK.path,
      NOTE.path,
    ]);
  });

  it(`P5 ${REQ} the incremental re-render of the Relations section draws the same remainder`, async () => {
    const b = build([TASK, NOTE]);
    await b.renderer.render(
      "",
      enhance(document.createElement("div")),
      {} as never,
    );
    b.relationsRenderer.render.mockClear();
    await incremental(b);
    expect(b.relationsRenderer.render).toHaveBeenCalledTimes(1);
    expect(pathsOf(b.relationsRenderer.render.mock.calls[0])).toEqual([
      NOTE.path,
    ]);
  });

  it(`P6a ${REQ} blocks took every relation: the full render draws no Relations table; no relations at all keeps the empty state`, async () => {
    const claimed = build([TASK]);
    await claimed.renderer.render(
      "",
      enhance(document.createElement("div")),
      {} as never,
    );
    expect(claimed.relationsRenderer.render).toHaveBeenCalledTimes(1);
    expect(pathsOf(claimed.relationsRenderer.render.mock.calls[0])).toEqual([]);
    expect(claimed.relationsRenderer.render.mock.calls[0][6]).toBe(
      RELATIONS_ALL_SHOWN_TEXT,
    );

    const none = build([]);
    await none.renderer.render(
      "",
      enhance(document.createElement("div")),
      {} as never,
    );
    expect(none.relationsRenderer.render).toHaveBeenCalledTimes(1);
    expect(pathsOf(none.relationsRenderer.render.mock.calls[0])).toEqual([]);
    expect(none.relationsRenderer.render.mock.calls[0][6]).toBeUndefined();
  });

  it(`P6b ${REQ} blocks took every relation: the incremental re-render draws no Relations table`, async () => {
    const claimed = build([TASK]);
    await claimed.renderer.render(
      "",
      enhance(document.createElement("div")),
      {} as never,
    );
    claimed.relationsRenderer.render.mockClear();
    await incremental(claimed);
    expect(claimed.relationsRenderer.render).toHaveBeenCalledTimes(1);
    expect(pathsOf(claimed.relationsRenderer.render.mock.calls[0])).toEqual([]);
    expect(claimed.relationsRenderer.render.mock.calls[0][6]).toBe(
      RELATIONS_ALL_SHOWN_TEXT,
    );
  });

  it(`P9 ${REQ} the groups a query-table block binds to $currentAsset leave the remainder (query read by the renderer's resolver)`, async () => {
    const b = build([TASK, NOTE, CONTRIBUTION], true);
    await b.renderer.render(
      "",
      enhance(document.createElement("div")),
      {} as never,
    );
    expect(b.relationsRenderer.render).toHaveBeenCalledTimes(1);
    expect(pathsOf(b.relationsRenderer.render.mock.calls[0])).toEqual([
      NOTE.path,
    ]);
  });

  it(`P7 ${REQ} the incremental re-render keeps the Layout of the last full render`, async () => {
    const b = build([TASK, NOTE]);
    await b.renderer.render(
      "",
      enhance(document.createElement("div")),
      {} as never,
    );
    b.relationsRenderer.render.mockClear();
    // The class changed since the page was drawn: no Layout targets it, but the
    // blocks on the page are still the goal Layout's.
    mockApp.metadataCache.getFileCache.mockImplementation(() => ({
      frontmatter: { exo__Instance_class: ["[[demo__Other]]"] },
    }));
    await incremental(b);
    expect(b.relationsRenderer.render).toHaveBeenCalledTimes(1);
    expect(pathsOf(b.relationsRenderer.render.mock.calls[0])).toEqual([
      NOTE.path,
    ]);
  });
  it(`P12 ${REQ} with the Layout renderer off the full and the incremental render draw every relation`, async () => {
    const b = build([TASK, NOTE], false, false);
    await b.renderer.render(
      "",
      enhance(document.createElement("div")),
      {} as never,
    );
    expect(b.relationsRenderer.render).toHaveBeenCalledTimes(1);
    expect(pathsOf(b.relationsRenderer.render.mock.calls[0])).toEqual([
      TASK.path,
      NOTE.path,
    ]);
    b.relationsRenderer.render.mockClear();
    await incremental(b);
    expect(b.relationsRenderer.render).toHaveBeenCalledTimes(1);
    expect(pathsOf(b.relationsRenderer.render.mock.calls[0])).toEqual([
      TASK.path,
      NOTE.path,
    ]);
  });
});
