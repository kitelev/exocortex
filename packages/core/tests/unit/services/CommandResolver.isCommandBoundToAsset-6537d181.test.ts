/**
 * ems__Bug 6537d181 — `CommandResolver.isCommandBoundToAsset`, the membership
 * check behind `apply`'s binding gate. It must answer exactly what
 * `resolveForAssetMulti(...).some(rc => rc.command.id === uid)` answers, while
 * loading no command other than the invoked one (and the rare overriding
 * bindings' commands): loading every bound neighbour printed their grounding
 * warnings on each apply.
 *
 * Axes:
 *   B1 parity over seven shapes (ancestor class, unbound, overridden by a
 *      loadable / by an unloadable binding, invoked command unloadable,
 *      targetPrototype, targetAsset);
 *   B2 a neighbour bound to the same class is not loaded;
 *   B3 an overriding neighbour IS loaded (its loadability decides the answer).
 */
import { CommandResolver } from "../../../src/services/CommandResolver";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";
import { Namespace } from "../../../src/domain/models/rdf/Namespace";

// TBox: exo__Asset ⊐ ems__Effort ⊐ ems__Task ⊐ ems__Meeting
const ASSET_UID = "493c2ae2-de56-47ec-954d-2eb8cb49bff7";
const EFFORT_UID = "086f71fa-dd30-4284-90cf-e609f2a6c461";
const TASK_UID = "1b20a8f0-d745-4e93-91db-4531b3df120e";
const MEETING_UID = "1b0a5e34-dd7f-4ead-b43a-6c7c5a5ecaca";


interface ClassFixture {
  uid: string;
  label: string;
  superClassLabel?: string;
}

function classFileIRI(uid: string): IRI {
  return new IRI(`obsidian://vault/assetspaces/ems/${uid}.md`);
}

function expandClassLabel(label: string): IRI | null {
  const parsed = Namespace.fromPropertyKey(label);
  if (!parsed) return null;
  return parsed.namespace.term(parsed.localName);
}

async function seedClass(
  store: InMemoryTripleStore,
  fixture: ClassFixture,
): Promise<IRI> {
  const subject = classFileIRI(fixture.uid);
  const triples: Triple[] = [
    new Triple(
      subject,
      Namespace.EXO.term("Asset_uid"),
      new Literal(fixture.uid),
    ),
    new Triple(
      subject,
      Namespace.EXO.term("Asset_label"),
      new Literal(fixture.label),
    ),
  ];
  if (fixture.superClassLabel) {
    const parent = expandClassLabel(fixture.superClassLabel);
    if (parent) {
      triples.push(
        new Triple(subject, Namespace.EXO.term("Class_superClass"), parent),
      );
    }
  }
  await store.addAll(triples);
  return subject;
}

async function seedTBox(store: InMemoryTripleStore): Promise<void> {
  await seedClass(store, { uid: ASSET_UID, label: "exo__Asset" });
  await seedClass(store, {
    uid: EFFORT_UID,
    label: "ems__Effort",
    superClassLabel: "exo__Asset",
  });
  await seedClass(store, {
    uid: TASK_UID,
    label: "ems__Task",
    superClassLabel: "ems__Effort",
  });
  await seedClass(store, {
    uid: MEETING_UID,
    label: "ems__Meeting",
    superClassLabel: "ems__Task",
  });
}

async function addGrounding(
  store: InMemoryTripleStore,
  uid: string,
): Promise<void> {
  const subject = new IRI(`obsidian://vault/${uid}.md`);
  await store.addAll([
    new Triple(
      subject,
      Namespace.RDF.term("type"),
      Namespace.EXOCMD.term("Grounding"),
    ),
    new Triple(subject, Namespace.EXO.term("Asset_uid"), new Literal(uid)),
    new Triple(
      subject,
      Namespace.EXO.term("Asset_label"),
      new Literal(`G ${uid}`),
    ),
    // property_set grounding-type UID (mirror of GroundingTypeUIDs.ts)
    new Triple(
      subject,
      Namespace.EXOCMD.term("Grounding_type"),
      new Literal("[[cf3bb923-f1f1-40be-b728-782844402426]]"),
    ),
    new Triple(
      subject,
      Namespace.EXOCMD.term("Grounding_targetProperty"),
      new Literal("ems__Effort_status"),
    ),
    new Triple(
      subject,
      Namespace.EXOCMD.term("Grounding_targetValue"),
      new Literal("done"),
    ),
  ]);
}

async function addCommand(
  store: InMemoryTripleStore,
  uid: string,
  name: string,
): Promise<void> {
  const subject = new IRI(`obsidian://vault/${uid}.md`);
  const groundingRef = `gnd-${uid}`;
  await addGrounding(store, groundingRef);
  await store.addAll([
    new Triple(
      subject,
      Namespace.RDF.term("type"),
      Namespace.EXOCMD.term("Command"),
    ),
    new Triple(subject, Namespace.EXO.term("Asset_uid"), new Literal(uid)),
    new Triple(subject, Namespace.EXO.term("Asset_label"), new Literal(name)),
    new Triple(
      subject,
      Namespace.EXOCMD.term("Command_grounding"),
      new IRI(`obsidian://vault/${groundingRef}.md`),
    ),
  ]);
}

async function addBinding(
  store: InMemoryTripleStore,
  opts: {
    uid: string;
    commandRef: string;
    targetClass?: string;
    targetPrototype?: string;
    targetAsset?: string;
    order?: number;
    overrides?: string[];
  },
): Promise<void> {
  const subject = new IRI(`obsidian://vault/${opts.uid}.md`);
  const triples: Triple[] = [
    new Triple(
      subject,
      Namespace.RDF.term("type"),
      Namespace.EXOCMD.term("CommandBinding"),
    ),
    new Triple(subject, Namespace.EXO.term("Asset_uid"), new Literal(opts.uid)),
    new Triple(
      subject,
      Namespace.EXO.term("Asset_label"),
      new Literal(`B ${opts.uid}`),
    ),
    new Triple(
      subject,
      Namespace.EXOCMD.term("CommandBinding_command"),
      new IRI(`obsidian://vault/${opts.commandRef}.md`),
    ),
  ];
  if (opts.targetClass) {
    triples.push(
      new Triple(
        subject,
        Namespace.EXOCMD.term("CommandBinding_targetClass"),
        new Literal(opts.targetClass),
      ),
    );
  }
  if (opts.targetPrototype) {
    triples.push(
      new Triple(
        subject,
        Namespace.EXOCMD.term("CommandBinding_targetPrototype"),
        new Literal(opts.targetPrototype),
      ),
    );
  }
  if (opts.targetAsset) {
    triples.push(
      new Triple(
        subject,
        Namespace.EXOCMD.term("CommandBinding_targetAsset"),
        new Literal(opts.targetAsset),
      ),
    );
  }
  if (opts.order !== undefined) {
    triples.push(
      new Triple(
        subject,
        Namespace.EXOCMD.term("CommandBinding_order"),
        new Literal(String(opts.order)),
      ),
    );
  }
  if (opts.overrides) {
    for (const ov of opts.overrides) {
      triples.push(
        new Triple(
          subject,
          Namespace.EXOCMD.term("CommandBinding_overrides"),
          new Literal(`[[${ov}]]`),
        ),
      );
    }
  }
  await store.addAll(triples);
}


const ASSET_IRI = "obsidian://vault/tasks/the-task.md";
const PROTO = "proto-uid-1";

async function addBrokenCommand(
  store: InMemoryTripleStore,
  uid: string,
): Promise<void> {
  // A command whose grounding does not exist: loadCommand returns null.
  const subject = new IRI(`obsidian://vault/${uid}.md`);
  await store.addAll([
    new Triple(subject, Namespace.RDF.term("type"), Namespace.EXOCMD.term("Command")),
    new Triple(subject, Namespace.EXO.term("Asset_uid"), new Literal(uid)),
    new Triple(subject, Namespace.EXO.term("Asset_label"), new Literal(`Broken ${uid}`)),
    new Triple(
      subject,
      Namespace.EXOCMD.term("Command_grounding"),
      new IRI(`obsidian://vault/missing-grounding-${uid}.md`),
    ),
  ]);
}

async function membershipViaFullPath(
  resolver: CommandResolver,
  uid: string,
  classes: string[],
  proto?: string,
): Promise<boolean> {
  const all = await resolver.resolveForAssetMulti(ASSET_IRI, classes, proto);
  return all.some((rc) => rc.command.id === uid);
}

describe("CommandResolver.isCommandBoundToAsset (ems__Bug 6537d181)", () => {
  let store: InMemoryTripleStore;

  beforeEach(async () => {
    store = new InMemoryTripleStore();
    await seedTBox(store);
    await addCommand(store, "cmd-ancestor", "Ancestor");
    await addBinding(store, { uid: "b-ancestor", commandRef: "cmd-ancestor", targetClass: "ems__Effort" });
    await addCommand(store, "cmd-unbound", "Unbound");
    await addBinding(store, { uid: "b-unbound", commandRef: "cmd-unbound", targetClass: "ems__Meeting" });
    await addCommand(store, "cmd-victim", "Victim");
    await addBinding(store, { uid: "b-victim", commandRef: "cmd-victim", targetClass: "ems__Task" });
    await addCommand(store, "cmd-overrider", "Overrider");
    await addBinding(store, { uid: "b-overrider", commandRef: "cmd-overrider", targetClass: "ems__Task", overrides: ["b-victim"] });
    await addCommand(store, "cmd-victim2", "Victim 2");
    await addBinding(store, { uid: "b-victim2", commandRef: "cmd-victim2", targetClass: "ems__Task" });
    await addBrokenCommand(store, "cmd-broken-overrider");
    await addBinding(store, { uid: "b-broken-overrider", commandRef: "cmd-broken-overrider", targetClass: "ems__Task", overrides: ["b-victim2"] });
    await addBrokenCommand(store, "cmd-broken");
    await addBinding(store, { uid: "b-broken", commandRef: "cmd-broken", targetClass: "ems__Task" });
    await addCommand(store, "cmd-proto", "Proto");
    await addBinding(store, { uid: "b-proto", commandRef: "cmd-proto", targetPrototype: PROTO });
    await addCommand(store, "cmd-asset", "Asset");
    await addBinding(store, { uid: "b-asset", commandRef: "cmd-asset", targetAsset: ASSET_IRI });
  });

  const shapes: Array<[string, string, boolean]> = [
    ["bound to an ancestor class", "cmd-ancestor", true],
    ["bound only to another class", "cmd-unbound", false],
    ["overridden by a loadable binding", "cmd-victim", false],
    ["overrider's command does not load ⇒ not overridden", "cmd-victim2", true],
    ["invoked command does not load", "cmd-broken", false],
    ["bound by targetPrototype", "cmd-proto", true],
    ["bound by targetAsset", "cmd-asset", true],
  ];

  it.each(shapes)("B1 %s — same answer as resolveForAssetMulti", async (_name, uid, expected) => {
    const full = await membershipViaFullPath(new CommandResolver(store), uid, ["ems__Task"], PROTO);
    const light = await new CommandResolver(store).isCommandBoundToAsset(uid, ASSET_IRI, ["ems__Task"], PROTO);
    expect(full).toBe(expected);
    expect(light).toBe(expected);
  });

  it("B1b no declared class ⇒ false, like resolveForAssetMulti's empty result", async () => {
    const resolver = new CommandResolver(store);
    expect(await resolver.isCommandBoundToAsset("cmd-asset", ASSET_IRI, [], PROTO)).toBe(false);
    expect(await membershipViaFullPath(resolver, "cmd-asset", [], PROTO)).toBe(false);
  });

  it("B2 neighbours bound to the same class are not loaded", async () => {
    const resolver = new CommandResolver(store);
    const spy = jest.spyOn(resolver, "loadCommand");
    try {
      expect(await resolver.isCommandBoundToAsset("cmd-ancestor", ASSET_IRI, ["ems__Task"], PROTO)).toBe(true);
      const loaded = new Set(spy.mock.calls.map((c) => c[0]));
      for (const neighbour of ["cmd-victim2", "cmd-broken", "cmd-proto", "cmd-asset", "cmd-unbound"]) {
        expect(loaded.has(neighbour)).toBe(false);
      }
      expect(loaded.has("cmd-ancestor")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("B3 an overriding neighbour's command is loaded — its loadability decides", async () => {
    const resolver = new CommandResolver(store);
    const spy = jest.spyOn(resolver, "loadCommand");
    try {
      await resolver.isCommandBoundToAsset("cmd-victim2", ASSET_IRI, ["ems__Task"], PROTO);
      const loaded = new Set(spy.mock.calls.map((c) => c[0]));
      expect(loaded.has("cmd-broken-overrider")).toBe(true);
      expect(loaded.has("cmd-overrider")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
