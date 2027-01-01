import { describe, expect, it } from "@jest/globals";
import {
  DomainIRI,
  DomainLiteral,
  DomainTriple,
  ExoQLAlgebraTranslator,
  ExoQLParser,
  ExoQLQueryExecutor,
  InMemoryTripleStore,
  TripleClassHierarchy,
  validateShaclStore,
} from "@kitelev/exocortex-core";
import { runShapesValidation } from "../../src/commands/validate-schema.js";

const exo = "https://exocortex.my/ontology/exo#";
const ems = "https://exocortex.my/ontology/ems#";
const person = "https://exocortex.my/ontology/person#";
const type = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const rdfs = "http://www.w3.org/2000/01/rdf-schema#";
const agent = ems + "Agent";
const documentClass = ems + "Document";
const human = person + "Person";
const employee = person + "Employee";
const file = person + "File";
const owner = ems + "Area_responsible";
const area = "obsidian://vault/ems/area.md";
const target = "obsidian://vault/person/target.md";

function edge(s: string, p: string, o: string) {
  return new DomainTriple(new DomainIRI(s), new DomainIRI(p), new DomainIRI(o));
}

function sub(child: string, parent: string) {
  return edge(child, rdfs + "subClassOf", parent);
}

// The same sh:class constraint as #3512, in the graph seen by the validators.
const property = "obsidian://vault/ems/responsible.md";
const base = [
  edge(property, type, exo + "Property"),
  new DomainTriple(
    new DomainIRI(property),
    new DomainIRI(rdfs + "label"),
    new DomainLiteral("ems__Area_responsible"),
  ),
  edge(property, rdfs + "domain", ems + "Area"),
  edge(property, rdfs + "range", agent),
  edge(area, type, ems + "Area"),
  edge(area, owner, target),
];
const extension = [sub(employee, human), sub(file, documentClass)];
const bridge = sub(human, agent);

async function asStore(triples: DomainTriple[]) {
  const store = new InMemoryTripleStore();
  await store.addAll(triples);
  return store;
}

describe("AssetSpace bridge — CLI and Obsidian SHACL reports", () => {
  const cases: [string, string, DomainTriple[], boolean][] = [
    ["exact", agent, [], true],
    ["missing bridge", human, [], false],
    ["direct", human, [bridge], true],
    ["transitive", employee, [bridge], true],
    ["native predicate", human, [edge(human, exo + "Class_superClass", agent)], true],
    ["reversed bridge", human, [sub(agent, human)], false],
    ["unrelated type", file, [bridge], false],
  ];
  it.each(cases)("%s", async (_name, actual, links, conforms) => {
    const graph = [...base, ...extension, ...links, edge(target, type, actual)];
    const cli = await runShapesValidation("", graph);
    const plugin = await validateShaclStore(await asStore(graph));
    expect(plugin).toEqual(cli);
    expect(cli.conforms).toBe(conforms);
    expect(cli.violations).toEqual(
      conforms
        ? []
        : [expect.objectContaining({
            constraint: "class",
            severity: "sh:Violation",
            focusNode: area,
            propertyPath: owner,
            expectedRange: agent,
          })],
    );
  });

  it("forgets a removed bridge on the next save", async () => {
    const store = await asStore([...base, bridge, edge(target, type, human)]);
    expect((await validateShaclStore(store))?.conforms).toBe(true);
    await store.remove(bridge);
    expect((await validateShaclStore(store))?.conforms).toBe(false);
  });

  it("does not turn an unresolved reference into a hard error", async () => {
    const cli = await runShapesValidation("", base);
    expect(await validateShaclStore(await asStore(base))).toEqual(cli);
    expect(cli.violations.map((v) => v.severity)).toEqual(["sh:Warning"]);
  });
});

// Monitor a finite contract. Here only Agent and Document are declared
// incompatible. A class below both would have no possible instance.
async function effects(graph: DomainTriple[]) {
  const hierarchy = new TripleClassHierarchy(graph);
  const below = (child: string, parent: string) => hierarchy.isSubClassOf(child, parent);
  const classes = [agent, documentClass, human, employee, file];
  const conflicts = classes.filter((c) => below(c, agent) && below(c, documentClass));
  const query = new ExoQLParser().parse(
    `SELECT DISTINCT ?child WHERE { ?child <${rdfs}subClassOf>+ <${documentClass}> }`,
  );
  const plan = new ExoQLAlgebraTranslator().translate(query);
  const rows = await new ExoQLQueryExecutor(await asStore(graph)).executeAll(plan);
  const answers = rows.map((row) => {
    const node = row.get("child");
    if (!(node instanceof DomainIRI)) throw new Error("Expected an IRI for ?child");
    return node.value;
  });
  return {
    conflicts,
    answers: answers.sort(),
    internal: below(agent, documentClass),
    reverse: below(agent, human),
  };
}

describe("AssetSpace bridge — protected entailments and SPARQL answers", () => {
  it("keeps existing answers and detects a spurious equivalence", async () => {
    const before = [...base, ...extension];
    const safe = [...before, bridge];
    const baseline = await effects(before);
    expect(baseline).toEqual({
      conflicts: [], answers: [file], internal: false, reverse: false,
    });
    expect(await effects(safe)).toEqual(baseline);
    expect((await effects([...safe, sub(agent, human)])).reverse).toBe(true);
  });

  it("exposes a cross-space path to a forbidden internal superclass", async () => {
    const broken = [...base, ...extension, bridge, sub(agent, file)];
    expect(await effects(broken)).toEqual({
      conflicts: [agent, human, employee],
      answers: [agent, human, employee, file].sort(),
      internal: true,
      reverse: false,
    });
  });
});
