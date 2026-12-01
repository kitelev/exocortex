/**
 * Integration: RDF → CommandResolver → NamedQueryRunner → GroundingExecutor
 * (req faf269bf — `exocmd__Grounding_targetQuery` TARGET-source).
 *
 * A command step could address exactly two things: the click-target, and the
 * asset a previous step created. A REIFIED link is neither — it has to be FOUND
 * from one of its ends. This suite proves the whole requirement end-to-end
 * against a realistic triple store + file system: nothing about the grounding is
 * mocked, `CommandResolver` parses `exocmd__Grounding_targetQuery` for real and
 * the real `NamedQueryRunner` runs the real SPARQL.
 *
 * The fixture mirrors the live consumer (RFC 85fa0652): an item, and a
 * separate reified "latest record" statement pointing at it. The command is
 * clicked on the ITEM, but the date must land on the STATEMENT.
 *
 * ⛤ The reified link deliberately lives in a DIFFERENT folder from the item, so
 * addressing it requires a real vault-relative PATH. A basename alone (what the
 * NamedQuery scalar's display `value` carries) could not locate it — which is
 * exactly why the resolver reads the raw `iri` and converts it via
 * `iriToVaultPath`.
 *
 * REVERT-VERIFY (integration-test-revert-verify rule) — one axis per guarantee,
 * each reddening only its own scenario:
 *   - neutralise the `targetQuery` branch in `executePropertySet`
 *       → Scenario 1 RED, Scenario 4 (back-compat) GREEN;
 *   - drop the mutual-exclusivity guard
 *       → Scenario 2 RED;
 *   - let an empty query fall back to the click-target
 *       → Scenario 3 RED.
 *
 * Regression control for the additive `NamedQueryScalar.iri` field: the sibling
 * suite `namedquery-value-source.test.ts` (the `targetValueQuery` VALUE-source,
 * which reads `value`/`kind`) must stay green — it is the contract-change gate.
 */

import { CommandResolver } from "../../../src/services/CommandResolver";
import {
  GroundingExecutor,
  ServiceRegistry,
} from "../../../src/services/GroundingExecutor";
import { NamedQueryRunner } from "../../../src/services/NamedQueryRunner";
import type { IQueryBodyResolver } from "../../../src/interfaces/IQueryBodyResolver";
import type {
  IFileSystemReader,
  IFileSystemWriter,
} from "../../../src/interfaces/IFileSystemAdapter";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";
import { Namespace } from "../../../src/domain/models/rdf/Namespace";

// -- in-memory fs (mirrors namedquery-value-source.test.ts) --
class InMemoryFileSystem implements IFileSystemReader, IFileSystemWriter {
  private files = new Map<string, string>();
  constructor(initial?: Record<string, string>) {
    if (initial)
      for (const [p, c] of Object.entries(initial)) this.files.set(p, c);
  }
  async readFile(path: string): Promise<string> {
    const c = this.files.get(path);
    if (c === undefined) throw new Error(`File not found: ${path}`);
    return c;
  }
  async fileExists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
  async getMarkdownFiles(): Promise<string[]> {
    return Array.from(this.files.keys()).filter((p) => p.endsWith(".md"));
  }
  async createFile(path: string, content: string): Promise<string> {
    this.files.set(path, content);
    return path;
  }
  async updateFile(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }
  async writeFile(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }
  async deleteFile(path: string): Promise<void> {
    this.files.delete(path);
  }
  async renameFile(oldPath: string, newPath: string): Promise<void> {
    const c = this.files.get(oldPath);
    if (c !== undefined) {
      this.files.set(newPath, c);
      this.files.delete(oldPath);
    }
  }
  get(path: string): string | undefined {
    return this.files.get(path);
  }
}

class MapQueryBodyResolver implements IQueryBodyResolver {
  constructor(private readonly bodies: Record<string, string>) {}
  async resolveSparql(uid: string): Promise<string | null> {
    return this.bodies[uid] ?? null;
  }
}

// -- ABox: an item, and the reified "latest record" statement about it --------
// The statement lives in a DIFFERENT folder than the item on purpose (see the
// header note): only a real path can address it.
const ITEM_IRI = "obsidian://vault/items/item-one.md";
const ITEM_PATH = "items/item-one.md";
const LINK_IRI = "obsidian://vault/items/links/latest-item-one.md";
const LINK_PATH = "items/links/latest-item-one.md";

// A second item that has NO such statement — drives Scenario 3.
const UNLINKED_ITEM_IRI = "obsidian://vault/items/item-two.md";
const UNLINKED_ITEM_PATH = "items/item-two.md";

const SAMPLE = "https://exocortex.my/ontology/sample";
const LATEST_RECORD_OF = `${SAMPLE}#LinkB_item`;

const QUERY_UID = "faf10001-0000-4000-8000-0000000000aa";
const CMD_UID = "cmd-confirm-item";
const GND_QUERY_UID = "gnd-link-via-targetquery";
const GND_BOTH_UID = "gnd-link-both-addressings";
const GND_PLAIN_UID = "gnd-link-no-targetquery";

// property_set grounding-type UID (GroundingTypeUIDs.ts)
const PROPERTY_SET_TYPE = "[[cf3bb923-f1f1-40be-b728-782844402426]]";

const RECORD_DATE = "2026-08-03";
const TARGET_PROPERTY = "sample__LinkB_on";

/** Find the reified statement whose subject-end is the clicked item. */
const FIND_LINK_BODY = `SELECT ?link WHERE { ?link <${LATEST_RECORD_OF}> $currentAsset }`;

/** Seed one property_set grounding; `extra` adds the variant-specific triples. */
function groundingTriples(uid: string, extra: Triple[] = []): Triple[] {
  const gnd = new IRI(`obsidian://vault/${uid}.md`);
  return [
    new Triple(
      gnd,
      Namespace.RDF.term("type"),
      Namespace.EXOCMD.term("Grounding"),
    ),
    new Triple(gnd, Namespace.EXO.term("Asset_uid"), new Literal(uid)),
    new Triple(
      gnd,
      Namespace.EXO.term("Asset_label"),
      new Literal("Record the latest date"),
    ),
    new Triple(
      gnd,
      Namespace.EXOCMD.term("Grounding_type"),
      new Literal(PROPERTY_SET_TYPE),
    ),
    new Triple(
      gnd,
      Namespace.EXOCMD.term("Grounding_targetProperty"),
      new Literal(TARGET_PROPERTY),
    ),
    new Triple(
      gnd,
      Namespace.EXOCMD.term("Grounding_targetValueLiteral"),
      new Literal(RECORD_DATE),
    ),
    ...extra,
  ];
}

async function seedCommandGraph(store: InMemoryTripleStore): Promise<void> {
  const queryRef = new IRI(`obsidian://vault/${QUERY_UID}.md`);
  const cmd = new IRI(`obsidian://vault/${CMD_UID}.md`);

  await store.addAll([
    // (a) the requirement's grounding: target addressed by NamedQuery
    ...groundingTriples(GND_QUERY_UID, [
      new Triple(
        new IRI(`obsidian://vault/${GND_QUERY_UID}.md`),
        Namespace.EXOCMD.term("Grounding_targetQuery"),
        queryRef,
      ),
    ]),
    // (b) both addressings at once — Scenario 2
    ...groundingTriples(GND_BOTH_UID, [
      new Triple(
        new IRI(`obsidian://vault/${GND_BOTH_UID}.md`),
        Namespace.EXOCMD.term("Grounding_targetQuery"),
        queryRef,
      ),
      new Triple(
        new IRI(`obsidian://vault/${GND_BOTH_UID}.md`),
        Namespace.EXOCMD.term("Grounding_targetsCreatedInstance"),
        new Literal("true"),
      ),
    ]),
    // (c) no targetQuery at all — Scenario 4 (every existing grounding)
    ...groundingTriples(GND_PLAIN_UID),
    // Command → the requirement's grounding
    new Triple(
      cmd,
      Namespace.RDF.term("type"),
      Namespace.EXOCMD.term("Command"),
    ),
    new Triple(cmd, Namespace.EXO.term("Asset_uid"), new Literal(CMD_UID)),
    new Triple(
      cmd,
      Namespace.EXO.term("Asset_label"),
      new Literal("Confirm item"),
    ),
    new Triple(
      cmd,
      Namespace.EXOCMD.term("Command_grounding"),
      new IRI(`obsidian://vault/${GND_QUERY_UID}.md`),
    ),
  ]);
}

/** The reified statement points at the item; the unlinked item has none. */
async function seedLink(store: InMemoryTripleStore): Promise<void> {
  store.add(
    new Triple(new IRI(LINK_IRI), new IRI(LATEST_RECORD_OF), new IRI(ITEM_IRI)),
  );
}

function seedFiles(): InMemoryFileSystem {
  return new InMemoryFileSystem({
    [ITEM_PATH]: [
      "---",
      "exo__Asset_uid: item-one",
      'exo__Asset_label: "Пример А"',
      "---",
      "# Item",
    ].join("\n"),
    [LINK_PATH]: [
      "---",
      "exo__Asset_uid: latest-item-one",
      `${TARGET_PROPERTY}: 2026-06-01`,
      "---",
      "# Latest record",
    ].join("\n"),
    [UNLINKED_ITEM_PATH]: [
      "---",
      "exo__Asset_uid: item-two",
      'exo__Asset_label: "Пример Б"',
      "---",
      "# Item",
    ].join("\n"),
  });
}

describe("req faf269bf — Grounding_targetQuery target-source (integration)", () => {
  let store: InMemoryTripleStore;
  let resolver: CommandResolver;
  let runner: NamedQueryRunner;
  let fs: InMemoryFileSystem;
  let executor: GroundingExecutor;

  beforeEach(async () => {
    store = new InMemoryTripleStore();
    await seedCommandGraph(store);
    await seedLink(store);
    resolver = new CommandResolver(store);
    runner = new NamedQueryRunner(
      new MapQueryBodyResolver({ [QUERY_UID]: FIND_LINK_BODY }),
      store,
    );
    fs = seedFiles();
    executor = new GroundingExecutor(fs, fs, new ServiceRegistry(), undefined, {
      namedQueryRunner: runner,
    });
  });

  it("@req:faf269bf-d4ff-4e84-b0ea-c41bf46da035 resolver parses Grounding_targetQuery to the bare query UID", async () => {
    const grounding = await resolver.loadGroundingByUid(GND_QUERY_UID);
    expect(grounding).not.toBeNull();
    expect(grounding?.targetQuery).toBe(QUERY_UID);
    // The VALUE-source stays untouched — the two are orthogonal.
    expect(grounding?.targetValueQuery).toBeUndefined();
  });

  // -- Scenario 1 -----------------------------------------------------------
  it("@req:faf269bf-d4ff-4e84-b0ea-c41bf46da035 Scenario 1: writes into the asset the query found, leaving the click-target untouched", async () => {
    const command = await resolver.loadCommand(CMD_UID);
    expect(command).not.toBeNull();

    const itemBefore = fs.get(ITEM_PATH)!;

    const result = await executor.execute(
      command!.grounding,
      ITEM_IRI,
      ITEM_PATH,
    );
    expect(result.success).toBe(true);

    // The date landed on the reified statement — addressed purely by the query,
    // and reachable only via its full path (it sits in a nested folder).
    const link = fs.get(LINK_PATH) ?? "";
    expect(link).toContain(`${TARGET_PROPERTY}: ${RECORD_DATE}`);
    expect(link).not.toContain("2026-06-01");

    // …and the clicked item is byte-for-byte untouched.
    expect(fs.get(ITEM_PATH)).toBe(itemBefore);
  });

  // -- Scenario 2 -----------------------------------------------------------
  it("@req:faf269bf-d4ff-4e84-b0ea-c41bf46da035 Scenario 2: refuses when targetQuery and targetsCreatedInstance are both set, writing nothing", async () => {
    const grounding = await resolver.loadGroundingByUid(GND_BOTH_UID);
    expect(grounding?.targetQuery).toBe(QUERY_UID);
    expect(grounding?.targetsCreatedInstance).toBe(true);

    const itemBefore = fs.get(ITEM_PATH)!;
    const linkBefore = fs.get(LINK_PATH)!;

    const result = await executor.execute(grounding!, ITEM_IRI, ITEM_PATH);

    expect(result.success).toBe(false);
    expect(result.error).toContain("mutually exclusive");
    // Nothing was written — neither addressing was silently chosen.
    expect(fs.get(ITEM_PATH)).toBe(itemBefore);
    expect(fs.get(LINK_PATH)).toBe(linkBefore);
  });

  // -- Scenario 3 -----------------------------------------------------------
  it("@req:faf269bf-d4ff-4e84-b0ea-c41bf46da035 Scenario 3: fails loudly when the query matches nothing and never falls back to the click-target", async () => {
    const command = await resolver.loadCommand(CMD_UID);
    const unlinkedBefore = fs.get(UNLINKED_ITEM_PATH)!;

    // This item has no reified statement → the query returns no rows.
    const result = await executor.execute(
      command!.grounding,
      UNLINKED_ITEM_IRI,
      UNLINKED_ITEM_PATH,
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("matched no asset");
    // The click-target must NOT have absorbed the write.
    expect(fs.get(UNLINKED_ITEM_PATH)).toBe(unlinkedBefore);
    expect(fs.get(UNLINKED_ITEM_PATH)).not.toContain(RECORD_DATE);
  });

  // -- Scenario 4 (back-compat control) -------------------------------------
  it("@req:faf269bf-d4ff-4e84-b0ea-c41bf46da035 Scenario 4: a grounding without targetQuery still writes into the click-target", async () => {
    const grounding = await resolver.loadGroundingByUid(GND_PLAIN_UID);
    expect(grounding?.targetQuery).toBeUndefined();

    const linkBefore = fs.get(LINK_PATH)!;

    const result = await executor.execute(grounding!, ITEM_IRI, ITEM_PATH);

    expect(result.success).toBe(true);
    expect(fs.get(ITEM_PATH) ?? "").toContain(
      `${TARGET_PROPERTY}: ${RECORD_DATE}`,
    );
    // The query-found asset is irrelevant here — untouched.
    expect(fs.get(LINK_PATH)).toBe(linkBefore);
  });
});
