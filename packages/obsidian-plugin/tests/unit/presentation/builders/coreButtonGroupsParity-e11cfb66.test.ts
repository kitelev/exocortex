/**
 * @req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 — axes A1 and A2 (RFC 40ada8af AC1):
 * core's grouping of visible command buttons (`groupCommandButtons`) equals the
 * plugin's command panel (`DynamicCommandButtonGroupBuilder.buildCategoryGroups`)
 * for an asset WITHOUT a layout command panel. The plugin does not change; this
 * test is what holds the two rules identical.
 *
 * Shared input — the first Gherkin scenario: visible commands in resolver order
 * with categories maintenance, none, status, " Planning ", review, creation,
 * criticality, plus a second button in three groups (capitalised "Maintenance",
 * empty "", "status") so within-group order is observable.
 *
 * Mutants that must turn this suite red (spec
 * packages/obsidian-plugin/tests/unit/presentation/builders/coreButtonGroupsParity-e11cfb66.spec.json):
 * swap two categories in the default order · do not lower-case the category ·
 * lose the last button of a group · put other last · lose a button.
 */
import {
  CommandExecutionFlow,
  GroundingType,
  groupCommandButtons,
} from "@kitelev/exocortex-core";
import type {
  CommandPromptAdapter,
  ResolvedCommand,
  UserInput,
} from "@kitelev/exocortex-core";
import { DynamicCommandButtonGroupBuilder } from "../../../../src/presentation/builders/button-groups/DynamicCommandButtonGroupBuilder";
import type { ButtonBuilderContext } from "../../../../src/presentation/builders/button-groups/ButtonBuilderTypes";

class NoPromptAdapter implements CommandPromptAdapter {
  async confirm(): Promise<boolean> {
    return true;
  }
  async promptInputSchema(): Promise<UserInput | null> {
    return null;
  }
}

const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };

function resolved(id: string, category: string | undefined): ResolvedCommand {
  return {
    command: {
      id,
      name: `Command ${id}`,
      category,
      grounding: {
        id: `g-${id}`,
        label: "g",
        type: GroundingType.PROPERTY_SET,
        targetProperty: "ems__Effort_status",
        targetValue: "done",
      },
    },
    binding: {
      id: `b-${id}`,
      label: `binding ${id}`,
      commandRef: id,
      targetClass: "ems__Task",
    },
  } as ResolvedCommand;
}

/** The shared input: visible commands in resolver order. */
const VISIBLE: ResolvedCommand[] = [
  resolved("m1", "maintenance"),
  resolved("o1", undefined),
  resolved("s1", "status"),
  resolved("p1", " Planning "),
  resolved("r1", "review"),
  resolved("c1", "creation"),
  resolved("k1", "criticality"),
  resolved("m2", "Maintenance"),
  resolved("o2", ""),
  resolved("s2", "status"),
];

interface GroupView {
  key: string;
  title: string;
  ids: string[];
}

async function pluginGroups(visible: ResolvedCommand[]): Promise<GroupView[]> {
  const builder = new DynamicCommandButtonGroupBuilder({
    commandResolver: {
      resolveForAssetMulti: jest.fn().mockResolvedValue(visible),
      getClassAncestors: jest.fn().mockResolvedValue([]),
      resolveLabelByUID: jest.fn(),
    } as never,
    preconditionEvaluator: {
      evaluate: jest.fn().mockResolvedValue(true),
      registerHostFunction: jest.fn(),
    } as never,
    commandExecutionFlow: new CommandExecutionFlow(
      { execute: jest.fn() } as never,
      { info: jest.fn(), success: jest.fn(), error: jest.fn(), warn: jest.fn() } as never,
      logger as never,
      new NoPromptAdapter(),
    ),
  });
  const context = {
    app: {},
    settings: {},
    plugin: {},
    file: { path: "test/file.md", basename: "file", parent: { path: "test" } },
    metadata: {
      exo__Asset_uid: "11111111-1111-4111-8111-111111111111",
      exo__Instance_class: ["[[ems__Task]]"],
    },
    instanceClass: "ems__Task",
    logger,
    refresh: jest.fn().mockResolvedValue(undefined),
  } as unknown as ButtonBuilderContext;
  const groups = await builder.buildCategoryGroups(context);
  return groups.map((g) => ({
    key: g.id.replace(/^dynamic-commands-/, ""),
    title: g.title,
    ids: g.buttons.map((b) => b.id.replace(/^dynamic-cmd-/, "")),
  }));
}

function coreGroups(visible: ResolvedCommand[]): GroupView[] {
  const buttons = visible.map((rc) => ({
    id: rc.command.id,
    category: rc.command.category ?? null,
  }));
  return groupCommandButtons(buttons).map((g) => ({
    key: g.category,
    title: g.title,
    ids: g.buttons.map((b) => b.id),
  }));
}

describe("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 core command-button groups equal the plugin's command panel (no layout panel)", () => {
  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 G1 group order, titles and in-group order follow the command-panel rule (hand-written expectation)", () => {
    expect(coreGroups(VISIBLE)).toEqual([
      { key: "creation", title: "Create", ids: ["c1"] },
      { key: "status", title: "Status", ids: ["s1", "s2"] },
      { key: "planning", title: "Planning", ids: ["p1"] },
      { key: "criticality", title: "Criticality", ids: ["k1"] },
      { key: "maintenance", title: "Maintenance", ids: ["m1", "m2"] },
      { key: "other", title: "Other", ids: ["o1", "o2"] },
      { key: "review", title: "Review", ids: ["r1"] },
    ]);
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 G2 core's groups equal buildCategoryGroups on the shared input (keys, titles, button ids in order)", async () => {
    const plugin = await pluginGroups(VISIBLE);
    expect(plugin.length).toBeGreaterThan(0);
    expect(coreGroups(VISIBLE)).toEqual(plugin);
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 G3 parity holds on every rotation of the shared input (the first-button order of the non-default groups changes)", async () => {
    for (let shift = 1; shift < VISIBLE.length; shift++) {
      const rotated = [...VISIBLE.slice(shift), ...VISIBLE.slice(0, shift)];
      expect(coreGroups(rotated)).toEqual(await pluginGroups(rotated));
    }
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 G4 the union of all groups' buttons is the visible set — no button lost or repeated", () => {
    const union = coreGroups(VISIBLE).flatMap((g) => g.ids);
    expect([...union].sort()).toEqual(VISIBLE.map((rc) => rc.command.id).sort());
    expect(new Set(union).size).toBe(union.length);
    for (const g of coreGroups(VISIBLE)) expect(g.ids.length).toBeGreaterThan(0);
  });
});
