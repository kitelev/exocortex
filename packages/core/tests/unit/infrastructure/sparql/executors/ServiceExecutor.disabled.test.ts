/**
 * EXOCORTEX_SPARQL_SERVICE switch (ems__Bug 781a45fc; off by default — req 815a9a13).
 *
 * SERVICE reaches the HTTP client only when the process enables it explicitly
 * (on / 1 / true / yes / enabled). Unset, empty, any other value and a runtime
 * without `process` keep it off — whatever query path leads to SERVICE: top
 * level, SILENT, nested in FILTER EXISTS.
 */
import {
  ServiceExecutor,
  ServiceExecutorError,
  SPARQL_SERVICE_ENV,
  isServiceDisabledByEnv,
} from "../../../../../src/infrastructure/sparql/executors/ServiceExecutor";
import type { ServiceOperation } from "../../../../../src/infrastructure/sparql/algebra/AlgebraOperation";
import { QueryExecutor } from "../../../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../../../src/domain/models/rdf/IRI";
import { SPARQLParser } from "../../../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../../../src/infrastructure/sparql/algebra/AlgebraTranslator";

const ONE_ROW_RESULT = { head: { vars: ["s"] }, results: { bindings: [{ s: { type: "uri", value: "http://example.org/r" } }] } };

const httpClient = () =>
  jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    statusText: "OK",
    json: jest.fn().mockResolvedValue(ONE_ROW_RESULT),
  } as unknown as Response);

const operation = (silent = false): ServiceOperation => ({
  type: "service",
  endpoint: "http://127.0.0.1:9/sparql",
  pattern: { type: "bgp", triples: [] },
  silent,
});

const drain = async (it: AsyncIterableIterator<unknown>): Promise<unknown[]> => {
  const out: unknown[] = [];
  for await (const x of it) out.push(x);
  return out;
};

describe("ServiceExecutor — EXOCORTEX_SPARQL_SERVICE switch", () => {
  const saved = process.env[SPARQL_SERVICE_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[SPARQL_SERVICE_ENV];
    else process.env[SPARQL_SERVICE_ENV] = saved;
  });

  it("S1 @req:815a9a13-0961-48da-829b-39e0b79d2663 unset: SERVICE is refused, the HTTP client is never called", async () => {
    delete process.env[SPARQL_SERVICE_ENV];
    const http = httpClient();
    const gen = jest.fn(() => "SELECT * {}");
    await expect(drain(new ServiceExecutor({ httpClient: http, maxRetries: 0 }).execute(operation(), gen))).rejects.toThrow(
      ServiceExecutorError,
    );
    expect(http).not.toHaveBeenCalled();
    expect(gen).not.toHaveBeenCalled();
  });

  it("S1b @req:815a9a13-0961-48da-829b-39e0b79d2663 on: SERVICE sends the request", async () => {
    process.env[SPARQL_SERVICE_ENV] = "on";
    const http = httpClient();
    const rows = await drain(new ServiceExecutor({ httpClient: http, maxRetries: 0 }).execute(operation(), () => "SELECT * {}"));
    expect(http).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
  });

  it("S2 off: refused, the HTTP client is never called", async () => {
    process.env[SPARQL_SERVICE_ENV] = "off";
    const http = httpClient();
    const gen = jest.fn(() => "SELECT * {}");
    await expect(drain(new ServiceExecutor({ httpClient: http }).execute(operation(), gen))).rejects.toThrow(
      ServiceExecutorError,
    );
    expect(http).not.toHaveBeenCalled();
    expect(gen).not.toHaveBeenCalled();
  });

  it("S3 off + SILENT: still refused — SILENT tolerates a failing endpoint, it is not permission", async () => {
    process.env[SPARQL_SERVICE_ENV] = "off";
    const http = httpClient();
    await expect(drain(new ServiceExecutor({ httpClient: http }).execute(operation(true), () => "SELECT * {}"))).rejects.toThrow(
      /SPARQL SERVICE is disabled/,
    );
    expect(http).not.toHaveBeenCalled();
  });

  it("S4 the refusal does not quote the endpoint", async () => {
    process.env[SPARQL_SERVICE_ENV] = "off";
    await expect(
      drain(new ServiceExecutor({ httpClient: httpClient() }).execute(operation(), () => "SELECT * {}")),
    ).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining("127.0.0.1") }));
  });

  it.each(["on", "1", "true", "YES", " enabled "])("S5 @req:815a9a13-0961-48da-829b-39e0b79d2663 value %p enables SERVICE", (v) => {
    process.env[SPARQL_SERVICE_ENV] = v;
    expect(isServiceDisabledByEnv()).toBe(false);
  });

  it.each(["", "   "])("S5b @req:815a9a13-0961-48da-829b-39e0b79d2663 empty value %p keeps SERVICE off", (v) => {
    process.env[SPARQL_SERVICE_ENV] = v;
    expect(isServiceDisabledByEnv()).toBe(true);
  });

  it("S5c @req:815a9a13-0961-48da-829b-39e0b79d2663 unset keeps SERVICE off", () => {
    delete process.env[SPARQL_SERVICE_ENV];
    expect(isServiceDisabledByEnv()).toBe(true);
  });

  it("S9 @req:815a9a13-0961-48da-829b-39e0b79d2663 a runtime without process (Obsidian mobile) keeps SERVICE off", () => {
    const real = globalThis.process;
    Object.defineProperty(globalThis, "process", { value: undefined, configurable: true, writable: true });
    let disabled: boolean;
    try {
      disabled = isServiceDisabledByEnv();
    } finally {
      Object.defineProperty(globalThis, "process", { value: real, configurable: true, writable: true });
    }
    expect(disabled).toBe(true);
  });

  it("S10 @req:815a9a13-0961-48da-829b-39e0b79d2663 the refusal names the switch and how to enable it", async () => {
    delete process.env[SPARQL_SERVICE_ENV];
    await expect(
      drain(new ServiceExecutor({ httpClient: httpClient() }).execute(operation(), () => "SELECT * {}")),
    ).rejects.toThrow(/EXOCORTEX_SPARQL_SERVICE=on/);
  });

  // Near misses (contain or start with an enabling word) pin an exact match:
  // a substring or prefix parser would enable federation on a typo.
  it.each(["off", "0", "false", "no", "disabled", "OFF", "of", "nope", "none", "non", "10", "only", "untrue", "enabledx", "yes please", "on;", "trueish"])(
    "S6 @req:815a9a13-0961-48da-829b-39e0b79d2663 value %p disables SERVICE (unknown values fail closed)",
    (v) => {
      process.env[SPARQL_SERVICE_ENV] = v;
      expect(isServiceDisabledByEnv()).toBe(true);
    },
  );

  it("S7 the environment is read at execution time, not at construction", async () => {
    process.env[SPARQL_SERVICE_ENV] = "on";
    const http = httpClient();
    const executor = new ServiceExecutor({ httpClient: http });
    delete process.env[SPARQL_SERVICE_ENV];
    await expect(drain(executor.execute(operation(), () => "SELECT * {}"))).rejects.toThrow(ServiceExecutorError);
    expect(http).not.toHaveBeenCalled();
  });

  it("S8 @req:815a9a13-0961-48da-829b-39e0b79d2663 explicit config wins over the environment in both directions", async () => {
    process.env[SPARQL_SERVICE_ENV] = "on";
    const http1 = httpClient();
    await expect(
      drain(new ServiceExecutor({ httpClient: http1, disabled: true }).execute(operation(), () => "SELECT * {}")),
    ).rejects.toThrow(ServiceExecutorError);
    expect(http1).not.toHaveBeenCalled();

    delete process.env[SPARQL_SERVICE_ENV];
    const http2 = httpClient();
    await drain(new ServiceExecutor({ httpClient: http2, disabled: false, maxRetries: 0 }).execute(operation(), () => "SELECT * {}"));
    expect(http2).toHaveBeenCalledTimes(1);
  });
});

describe("QueryExecutor — SERVICE switch through parsed queries", () => {
  const saved = process.env[SPARQL_SERVICE_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[SPARQL_SERVICE_ENV];
    else process.env[SPARQL_SERVICE_ENV] = saved;
  });

  const run = async (query: string, http: jest.Mock) => {
    const store = new InMemoryTripleStore();
    await store.add(
      new Triple(new IRI("http://example.org/a"), new IRI("http://example.org/p"), new IRI("http://example.org/b")),
    );
    const executor = new QueryExecutor(store, { serviceConfig: { httpClient: http, maxRetries: 0, retryDelay: 0 } });
    const algebra = new AlgebraTranslator().translate(new SPARQLParser().parse(query));
    return executor.executeAll(algebra).then(
      (rows) => ({ rows, error: undefined as unknown }),
      (error) => ({ rows: [] as unknown[], error }),
    );
  };

  const TOP = "SELECT ?s WHERE { SERVICE <http://127.0.0.1:9/sparql> { ?s ?p ?o } }";
  const IN_EXISTS = "SELECT ?s WHERE { ?s ?p ?o FILTER EXISTS { SERVICE <http://127.0.0.1:9/sparql> { ?x ?y ?z } } }";

  it("Q1 baseline: with the switch on both forms reach the HTTP client", async () => {
    process.env[SPARQL_SERVICE_ENV] = "on";
    const http1 = httpClient();
    await run(TOP, http1);
    expect(http1).toHaveBeenCalled();
    const http2 = httpClient();
    await run(IN_EXISTS, http2);
    expect(http2).toHaveBeenCalled();
  });

  it("Q2 off: top-level SERVICE is refused before any request", async () => {
    process.env[SPARQL_SERVICE_ENV] = "off";
    const http = httpClient();
    const { error } = await run(TOP, http);
    expect(String(error)).toMatch(/SPARQL SERVICE is disabled/);
    expect(http).not.toHaveBeenCalled();
  });

  it("Q3 off: SERVICE nested in FILTER EXISTS sends no request; the filter evaluates as false", async () => {
    process.env[SPARQL_SERVICE_ENV] = "off";
    const http = httpClient();
    const { rows, error } = await run(IN_EXISTS, http);
    expect(http).not.toHaveBeenCalled();
    expect(error).toBeUndefined();
    expect(rows).toHaveLength(0);
  });

  // Every graph-pattern position SERVICE can occupy: with the switch on each
  // form reaches the HTTP client (so the refusing half is not vacuous); unset
  // (the default) and "off" send nothing. `outcome` pins what the caller observes: a visible refusal, or —
  // inside an expression — the engine's usual treatment of an evaluation error.
  const SVC = "SERVICE <http://127.0.0.1:9/sparql> { ?x ?y ?z }";
  const FORMS: Array<[string, string, "refused" | "empty" | "unbound"]> = [
    ["OPTIONAL", `SELECT ?s WHERE { ?s ?p ?o OPTIONAL { ${SVC} } }`, "refused"],
    ["OPTIONAL SILENT", `SELECT ?s WHERE { ?s ?p ?o OPTIONAL { SERVICE SILENT <http://127.0.0.1:9/sparql> { ?x ?y ?z } } }`, "refused"],
    ["UNION", `SELECT ?s WHERE { { ?s ?p ?o } UNION { ${SVC} } }`, "refused"],
    ["MINUS", `SELECT ?s WHERE { ?s ?p ?o MINUS { ${SVC} } }`, "refused"],
    ["subquery", `SELECT ?x WHERE { { SELECT ?x WHERE { ${SVC} } } }`, "refused"],
    ["FILTER NOT EXISTS", `SELECT ?s WHERE { ?s ?p ?o FILTER NOT EXISTS { ${SVC} } }`, "empty"],
    ["BIND(EXISTS)", `SELECT ?s ?b WHERE { ?s ?p ?o BIND(EXISTS { ${SVC} } AS ?b) }`, "unbound"],
  ];

  it.each(FORMS)("Q4 @req:815a9a13-0961-48da-829b-39e0b79d2663 %s: on reaches the HTTP client, unset sends nothing", async (_name, query, outcome) => {
    process.env[SPARQL_SERVICE_ENV] = "on";
    const httpOn = httpClient();
    await run(query, httpOn);
    expect(httpOn).toHaveBeenCalled();

    delete process.env[SPARQL_SERVICE_ENV];
    const httpOff = httpClient();
    const { rows, error } = await run(query, httpOff);
    expect(httpOff).not.toHaveBeenCalled();
    if (outcome === "refused") {
      expect(String(error)).toMatch(/SPARQL SERVICE is disabled/);
    } else {
      expect(error).toBeUndefined();
      if (outcome === "empty") expect(rows).toHaveLength(0);
      else {
        expect(rows).toHaveLength(1);
        expect((rows[0] as { get(v: string): unknown }).get("b")).toBeUndefined();
      }
    }
  });
});
