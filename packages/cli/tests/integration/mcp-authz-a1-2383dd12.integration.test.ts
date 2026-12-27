import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { execFileSync } from "child_process";
import { linkSync, symlinkSync } from "fs";
import {
  asset as parsePolicyAsset,
  regularBytes,
} from "../../src/mcp/authz/policy.js";
import {
  compilePolicy,
  digestPolicyRecords,
} from "../../src/mcp/authz/policy.js";

// Coverage CI runs from the repo root without a prebuilt CLI. Compile the
// actual entry and workspace source once into a disposable package, using
// esbuild's production-style standalone Node bundle, not a fake query engine.
let cliFixtureRoot: string | undefined;
let fixtureCliEntry: string;
beforeAll(() => {
  cliFixtureRoot = realpathSync.native(mkdtempSync(join("/tmp", "mra-cli-")));
  fixtureCliEntry = join(cliFixtureRoot, "pkg", "dist", "index.cjs");
  const cliDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const options = {
    absWorkingDir: cliDir,
    entryPoints: ["src/index.ts"],
    bundle: true,
    platform: "node",
    target: "node18",
    format: "cjs",
    outfile: fixtureCliEntry,
    alias: {
      "@kitelev/exocortex-core": resolve(cliDir, "../core/src/index.ts"),
      "@kitelev/exocortex-services": resolve(
        cliDir,
        "../services/src/index.ts",
      ),
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      __CLI_VERSION__: JSON.stringify("a1-synthetic"),
    },
    keepNames: true,
    logLevel: "silent",
  };
  execFileSync(
    process.execPath,
    [
      "-e",
      "require('esbuild').buildSync(JSON.parse(process.argv[1]))",
      JSON.stringify(options),
    ],
    { cwd: cliDir, timeout: 20_000, stdio: "pipe" },
  );
}, 30000);
afterAll(() => {
  if (cliFixtureRoot) rmSync(cliFixtureRoot, { recursive: true, force: true });
});

const id = (n: number) =>
  "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const POLICY = id(1),
  A = id(2),
  B = id(3),
  SA = id(4),
  SB = id(5),
  TASK = id(6),
  X = id(7),
  HIDDEN = id(8);
const ref = (value: string) => "[[" + value + "]]";
const asset = (uid: string, kind: string, fields: Record<string, unknown>) =>
  Buffer.from(
    "---\n" +
      JSON.stringify({
        exo__Asset_uid: uid,
        exo__Instance_class: ref(kind),
        ...fields,
      }) +
      "\n---\n",
  );
function fixture() {
  const root = realpathSync.native(mkdtempSync(join("/tmp", "mra-")));
  chmodSync(root, 0o700);
  const records = new Map<string, Buffer>();
  const add = (i: string, kind: string, fields: Record<string, unknown>) =>
    records.set(i + ".md", asset(i, kind, fields));
  add(POLICY, "authz__Policy", { authz__Policy_resource: "projected" });
  add(A, "authz__Principal", {});
  add(B, "authz__Principal", {});
  for (const [n, p, space, deny] of [
    [10, A, SA, false],
    [11, A, SA, true],
    [12, B, SB, false],
  ] as const) {
    add(id(n), "authz__ResourceSelector", {
      authz__ResourceSelector_space: ref(space),
      authz__ResourceSelector_class: ref(TASK),
      ...(deny ? { authz__ResourceSelector_asset: ref(HIDDEN) } : {}),
    });
    add(id(n + 20), "authz__Rule", {
      authz__Rule_policy: ref(POLICY),
      authz__Rule_principal: ref(p),
      authz__Rule_selector: ref(id(n)),
      authz__Rule_effect: deny ? "Deny" : "Allow",
      authz__Rule_operation: ["ReadMetadata", "Query"],
    });
  }
  for (const [file, b] of records)
    writeFileSync(join(root, file), b, { mode: 0o600 });
  return {
    root,
    records,
    clean: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("read realm graph policy @req:2383dd12-be64-5434-b995-546613b30bff", () => {
  it("A1 @req:2383dd12-be64-5434-b995-546613b30bff enforces exact owner, space, class and deny-overrides independently of rule order", () => {
    const f = fixture();
    try {
      const policy = compilePolicy(
        f.root,
        digestPolicyRecords(f.records),
        "projected",
      );
      expect(
        policy.decide(A, "ReadMetadata", { uid: X, space: SA, classUid: TASK }),
      ).toBe(true);
      expect(
        policy.decide(A, "ReadMetadata", {
          uid: HIDDEN,
          space: SA,
          classUid: TASK,
        }),
      ).toBe(false);
      expect(
        policy.decide(A, "ReadBody", { uid: X, space: SA, classUid: TASK }),
      ).toBe(false);
      expect(
        policy.decide(B, "Query", { uid: X, space: SA, classUid: TASK }),
      ).toBe(false);
      expect(
        policy.decide(B, "Query", { uid: X, space: SB, classUid: TASK }),
      ).toBe(true);
      expect(
        policy.decide(A, "Query", { uid: X, space: SA, classUid: id(999) }),
      ).toBe(false);
    } finally {
      f.clean();
    }
  });
  it("A2 @req:2383dd12-be64-5434-b995-546613b30bff refuses an unapproved graph revision, wrong resource and duplicate YAML field", () => {
    const f = fixture();
    try {
      const crlf = Buffer.from(
        "\ufeff---\r\nexo__Asset_uid: " +
          A +
          '\r\nexo__Instance_class: "[[authz__Principal]]"\r\n---\r\nbody',
      );
      expect(parsePolicyAsset(crlf)).toEqual({
        m: { exo__Asset_uid: A, exo__Instance_class: "[[authz__Principal]]" },
        body: "body",
      });
      expect(() =>
        parsePolicyAsset(
          Buffer.from("---\nexo__Asset_uid: " + A + "\n---bad\nbody"),
        ),
      ).toThrow();
      const ordinary = join(f.root, "canary");
      writeFileSync(ordinary, "synthetic", { mode: 0o600 });
      expect(regularBytes(ordinary, 32, true).toString()).toBe("synthetic");
      const alias = join(f.root, "alias");
      symlinkSync(ordinary, alias);
      expect(() => regularBytes(alias, 32, true)).toThrow();
      rmSync(alias);
      linkSync(ordinary, alias);
      expect(() => regularBytes(ordinary, 32, true)).toThrow();
      rmSync(alias);
      expect(() => regularBytes(ordinary, 2, true)).toThrow();
      rmSync(ordinary);

      const revision = digestPolicyRecords(f.records);
      expect(() => compilePolicy(f.root, revision, "other")).toThrow();
      const extra = asset(id(99), "authz__Rule", {
        authz__Rule_policy: ref(POLICY),
        authz__Rule_principal: ref(A),
        authz__Rule_selector: ref(id(10)),
        authz__Rule_effect: "Allow",
        authz__Rule_operation: ["ReadBody"],
      });
      writeFileSync(join(f.root, id(99) + ".md"), extra, { mode: 0o600 });
      expect(() => compilePolicy(f.root, revision, "projected")).toThrow();
      rmSync(join(f.root, id(99) + ".md"));
      const bad = Buffer.from(
        "---\nexo__Asset_uid: " +
          A +
          "\nexo__Asset_uid: " +
          B +
          '\nexo__Instance_class: "[[authz__Principal]]"\n---\n',
      );
      f.records.set(A + ".md", bad);
      writeFileSync(join(f.root, A + ".md"), bad, { mode: 0o600 });
      expect(() =>
        compilePolicy(f.root, digestPolicyRecords(f.records), "projected"),
      ).toThrow();
    } finally {
      f.clean();
    }
  });
});

import { mkdirSync, existsSync, readFileSync } from "fs";
import { request } from "http";
import {
  prepareAuthorizedProjection,
  projectedPath,
} from "../../src/mcp/authz/projection.js";
import { readRealmConfig } from "../../src/mcp/authz/config.js";
import { sha256 } from "../../src/mcp/authz/policy.js";
import {
  AuthorizedReadRealm,
  authorizedRunnerFactory,
} from "../../src/mcp/authz/readRealm.js";
import {
  OAuthServer,
  createOAuthRouter,
} from "../../src/mcp/oauth/authServer.js";
import {
  AuthStore,
  ensureStateDir,
  STATE_FILES,
} from "../../src/mcp/oauth/authState.js";
import { listenOnSocket } from "../../src/mcp/httpTransport.js";
import { createSelfCliRunner } from "../../src/mcp/cliRunner.js";
import { resolve } from "path";

const TASK_CLASS = "1b20a8f0-d745-4e93-91db-4531b3df120e";
const LAYOUT = id(40),
  BLOCK = id(41),
  QUERY = id(42),
  SHARED = id(43);
const CLASS = [
  "08d00289-a5c8-4df1-8885-40a00a014004",
  "0e865363-da38-480c-824f-e59aabec3514",
  "54e4c6f9-ffc4-4309-85e5-560896d69b0d",
];
function realmFixture() {
  const f = fixture();
  const root = f.root;
  const policyDir = join(root, "policy"),
    source = join(root, "source"),
    copies = join(root, "copies");
  for (const p of [policyDir, source, copies]) mkdirSync(p, { mode: 0o700 });
  const records = new Map<string, Buffer>();
  const put = (i: string, k: string, fields: Record<string, unknown>) =>
    records.set(i + ".md", asset(i, k, fields));
  put(POLICY, "authz__Policy", { authz__Policy_resource: "projected" });
  put(A, "authz__Principal", {});
  put(B, "authz__Principal", {});
  let i = 100;
  for (const [p, space, cl, effect, ops, target] of [
    [A, SA, TASK_CLASS, "Allow", ["ReadMetadata", "Query", "ReadBody"], null],
    [A, SA, TASK_CLASS, "Deny", ["ReadMetadata", "Query"], HIDDEN],
    [B, SB, TASK_CLASS, "Allow", ["ReadMetadata", "Query"], null],
    ...[A, B].flatMap((p) =>
      CLASS.map((cl) => [
        p,
        SHARED,
        cl,
        "Allow",
        ["ReadMetadata", "Query", "ReadBody", "ExecuteNamedQuery"],
        null,
      ]),
    ),
  ] as [string, string, string, string, string[], string | null][]) {
    const selector = id(i++),
      rule = id(i++);
    put(selector, "authz__ResourceSelector", {
      authz__ResourceSelector_space: ref(space),
      authz__ResourceSelector_class: ref(cl),
      ...(target ? { authz__ResourceSelector_asset: ref(target) } : {}),
    });
    put(rule, "authz__Rule", {
      authz__Rule_policy: ref(POLICY),
      authz__Rule_principal: ref(p),
      authz__Rule_selector: ref(selector),
      authz__Rule_effect: effect,
      authz__Rule_operation: ops,
    });
  }
  for (const [name, bytes] of records)
    writeFileSync(join(policyDir, name), bytes, { mode: 0o600 });
  const files: { path: string; space: string; sha256: string }[] = [];
  const packageRecords = new Map<string, Buffer>();
  const sourcePut = (
    folder: string,
    space: string,
    u: string,
    k: string,
    label: string,
    props: Record<string, unknown>,
    body = "",
  ) => {
    const bytes = Buffer.concat([
      asset(u, k, { exo__Asset_label: label, ...props }),
      Buffer.from(body),
    ]);
    const path =
      "assetspaces/synthetic/" +
      folder +
      "/" +
      (u === X ? HIDDEN + "/" : "") +
      u +
      ".md";
    mkdirSync(
      join(
        source,
        "assetspaces",
        "synthetic",
        folder,
        ...(u === X ? [HIDDEN] : []),
      ),
      {
        recursive: true,
        mode: 0o700,
      },
    );
    writeFileSync(join(source, path), bytes, { mode: 0o600 });
    files.push({ path, space, sha256: sha256(bytes) });
    if ([LAYOUT, BLOCK, QUERY].includes(u))
      packageRecords.set(u + ".md", bytes);
    return path;
  };
  const aPath = sourcePut(
    "a",
    SA,
    X,
    "ems__Task",
    "Alice task",
    { exo__Asset_isDefinedBy: ref(HIDDEN) },
    "Safe body",
  );
  const hiddenPath = sourcePut(
    "a",
    SA,
    HIDDEN,
    "ems__Task",
    "Sentinel hidden",
    {},
    "HIDDEN BODY",
  );
  const bPath = sourcePut(
    "b",
    SB,
    id(80),
    "ems__Task",
    "Bob task",
    {},
    "BOB BODY",
  );
  sourcePut("shared", SHARED, LAYOUT, "exo__Layout", "Task table", {
    exo__Layout_targetClass: ref("ems__Task"),
  });
  sourcePut("shared", SHARED, BLOCK, "query__TableBlock", "Table", {
    exo__LayoutBlock_layout: ref(LAYOUT),
    query__TableBlock_query: ref(QUERY),
    exo__LayoutBlock_order: 1,
    exo__LayoutBlock_title: "Tasks",
    query__TableBlock_limit: 10,
  });
  sourcePut(
    "shared",
    SHARED,
    QUERY,
    "query__NamedQuery",
    "Tasks query",
    {},
    '```sparql\nPREFIX exo: <https://exocortex.my/ontology/exo#>\nSELECT ?s ?label WHERE { ?s exo:Asset_label ?label . FILTER(CONTAINS(STR(?label), " task")) }\n```\n',
  );
  const rdf = "PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>\n";
  for (const [u, label, query] of [
    [
      "5ba1031d-2c6e-4528-ab81-fb768d8e061a",
      "Count class",
      "SELECT (COUNT(?instance) AS ?count) WHERE { ?instance rdf:type ?class . FILTER(CONTAINS(STR(?class), $className)) }",
    ],
    [
      "efb7bb79-6378-44b0-b1ca-9a27e3eeb684",
      "Class properties",
      "SELECT ?property (COUNT(?value) AS ?usageCount) WHERE { ?instance rdf:type ?class . ?instance ?property ?value . FILTER(CONTAINS(STR(?class), $className)) FILTER(?property != rdf:type) } GROUP BY ?property ORDER BY DESC(?usageCount)",
    ],
    [
      "b6aa1da9-96b9-4066-99a9-f81cc8b316aa",
      "List classes",
      "SELECT ?class (COUNT(?instance) AS ?count) WHERE { ?instance rdf:type ?class } GROUP BY ?class ORDER BY DESC(?count)",
    ],
  ])
    sourcePut(
      "shared",
      SHARED,
      u,
      "query__NamedQuery",
      label,
      {},
      "```sparql\n" + rdf + query + "\n```\n",
    );
  const sourceManifest = join(root, "manifest.json"),
    configPath = join(root, "control.json");
  const manifest = Buffer.from(JSON.stringify({ version: 1, files }));
  writeFileSync(sourceManifest, manifest, { mode: 0o600 });
  const view = {
    uid: LAYOUT,
    revision: digestPolicyRecords(packageRecords),
    active: true,
  };
  const control = {
    version: 1,
    realm: "projected",
    policyDir,
    policyDigest: digestPolicyRecords(records),
    sourceManifest,
    sourceDigest: sha256(manifest),
    principals: { alice: { uid: A, view }, bob: { uid: B, view } },
  };
  writeFileSync(configPath, JSON.stringify(control), { mode: 0o600 });
  const config = readRealmConfig(configPath);
  const boundary = {
    effective: new Set([SA, SB, SHARED]),
    folderMap: new Map([
      ["assetspaces/synthetic/a", SA],
      ["assetspaces/synthetic/b", SB],
      ["assetspaces/synthetic/shared", SHARED],
    ]),
  };
  return {
    ...f,
    source,
    copies,
    configPath,
    config,
    boundary,
    aPath,
    bPath,
    hiddenPath,
    control,
  };
}
const ask = (u: string) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: {
    name: "sparql_query",
    arguments: { query: "ASK { <urn:uuid:" + u + "> ?p ?o }" },
  },
});
function post(
  socket: string,
  path: string,
  token: string | undefined,
  body: unknown,
): Promise<{ status: number; text: string }> {
  return new Promise((done, reject) => {
    const data = JSON.stringify(body);
    const req = request(
      {
        socketPath: socket,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += String(c)));
        res.on("end", () => done({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}
describe("actual isolated read projection, HTTP grant and portable View", () => {
  it("A3 physically excludes denied rows, links and body before query; mounts one shared descriptor @req:2383dd12-be64-5434-b995-546613b30bff @req:d04b0449-30be-5a00-947b-36220a698572", () => {
    const f = realmFixture();
    try {
      const a = join(f.copies, "a"),
        b = join(f.copies, "b");
      mkdirSync(a);
      mkdirSync(b);
      const left = prepareAuthorizedProjection(
        f.source,
        a,
        f.config,
        f.config.principals.get("alice")!,
        f.boundary,
      );
      const right = prepareAuthorizedProjection(
        f.source,
        b,
        f.config,
        f.config.principals.get("bob")!,
        f.boundary,
      );
      expect(existsSync(join(a, projectedPath(HIDDEN)))).toBe(false);
      expect(existsSync(join(a, projectedPath(id(80))))).toBe(false);
      expect(existsSync(join(b, projectedPath(X)))).toBe(false);
      expect(readFileSync(join(a, projectedPath(X)), "utf8")).not.toContain(
        HIDDEN,
      );
      expect(left.bodyPaths.has(projectedPath(X))).toBe(true);
      expect(right.bodyPaths.has(projectedPath(id(80)))).toBe(false);
      expect(left.view?.block.query).toBe(QUERY);
      expect(left.view).toEqual(right.view);
      f.control.principals.alice.view = {
        ...f.control.principals.alice.view,
        active: false,
      };
      writeFileSync(f.configPath, JSON.stringify(f.control), { mode: 0o600 });
      const c = join(f.copies, "c");
      mkdirSync(c);
      const newer = readRealmConfig(f.configPath);
      expect(
        prepareAuthorizedProjection(
          f.source,
          c,
          newer,
          newer.principals.get("alice")!,
          f.boundary,
        ).view?.active,
      ).toBe(false);
    } finally {
      f.clean();
    }
  });
  it("A4 @req:d04b0449-30be-5a00-947b-36220a698572 authenticates HTTP owner, calls the real CLI against only the projected vault and withholds in-flight revoked output @req:2383dd12-be64-5434-b995-546613b30bff", async () => {
    const f = realmFixture();
    const auth = ensureStateDir(join(f.root, "auth"));
    const access = {
      version: 1,
      owners: { alice: { name: "Alice" }, bob: { name: "Bob" } },
      profiles: {
        old: { owners: ["alice"], sensitive: false },
        projected: { owners: ["alice", "bob"], sensitive: false },
      },
      legacy: { owner: "alice", profile: "old" },
    };
    writeFileSync(join(auth, STATE_FILES.access), JSON.stringify(access), {
      mode: 0o600,
    });
    const store = new AuthStore(auth);
    const url = "https://mcp.example.test";
    const resource = url + "/p/projected/mcp";
    const client = store.registerClient(
      ["https://client.example.test/callback"],
      "synthetic",
    )!.clientId;
    const alice = store.issueTokens(client, resource, {
      owner: "alice",
      profile: "projected",
      authenticatedAt: Date.now(),
    });
    const bob = store.issueTokens(client, resource, {
      owner: "bob",
      profile: "projected",
      authenticatedAt: Date.now(),
    });
    let revoke = false;
    let changeRevision = false;
    const realm = new AuthorizedReadRealm({
      configPath: f.configPath,
      initial: f.config,
      source: f.source,
      exoProfile: id(900),
      copies: f.copies,
      version: "test",
      boundary: async () => f.boundary,
      makeRunner: () => async (args, options) => {
        const answer = await createSelfCliRunner(fixtureCliEntry)(
          args,
          options,
        );
        if (changeRevision) {
          writeFileSync(
            f.configPath,
            JSON.stringify({ ...f.control, sourceDigest: "0".repeat(64) }),
            { mode: 0o600 },
          );
        }
        if (revoke) store.revokeAll();
        return answer;
      },
    });
    let legacyCalls = 0;
    const server = await listenOnSocket(
      createOAuthRouter(
        async (_req, res) => {
          legacyCalls++;
          res.end("legacy");
        },
        new OAuthServer({ publicUrl: url, store }),
        () => undefined,
        realm,
      ),
      join(f.root, "sock"),
    );
    try {
      const path = "/p/projected/mcp";
      expect(
        (await post(join(f.root, "sock"), path, undefined, ask(HIDDEN))).status,
      ).toBe(401);
      const response = await post(
        join(f.root, "sock"),
        path,
        alice.accessToken,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "sparql_query",
            arguments: { query: "SELECT ?s ?p ?o WHERE {?s ?p ?o}" },
          },
        },
      );
      expect(response.status).toBe(200);
      expect(response.text).toContain("Alice task");
      expect(response.text).not.toContain("Sentinel hidden");
      expect(response.text).not.toContain("Bob task");
      expect(response.text).not.toContain(HIDDEN);
      const call = (name: string, args: Record<string, unknown>) => ({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name, arguments: args },
      });
      const rpc = async (name: string, args: Record<string, unknown>) => {
        const answer = await post(
          join(f.root, "sock"),
          path,
          alice.accessToken,
          call(name, args),
        );
        expect(answer.status).toBe(200);
        return JSON.parse(answer.text).result;
      };
      const seen = await rpc("search", { text: "task" });
      expect(seen.content[0].text).toContain("Alice task");
      expect(seen.content[0].text).not.toContain("Bob task");
      const open = await rpc("asset_card", { target: X });
      expect(open.content[0].text).toContain("Alice task");
      const hiddenCard = await rpc("asset_card", { target: HIDDEN });
      expect(hiddenCard.content[0].text).not.toContain("Sentinel hidden");
      const resolved = await rpc("resolve", { uid: X });
      expect(resolved.content[0].text).toContain(projectedPath(X));
      expect(resolved.content[0].text).not.toContain(HIDDEN);
      expect(resolved.content[0].text).not.toContain(f.aPath);
      const missing = await rpc("resolve", { uid: HIDDEN });
      expect(missing.content[0].text).not.toContain(f.hiddenPath);
      const named = await rpc("run_named_query", { uid: QUERY });
      expect(named.content[0].text).toContain("Alice task");
      expect(named.content[0].text).not.toContain("Bob task");
      const shortResolved = await rpc("resolve", { uid: X.slice(0, -1) });
      expect(shortResolved.content[0].text).toContain(projectedPath(X));
      expect(shortResolved.content[0].text).not.toContain(HIDDEN);
      const declinedQuery = await rpc("run_named_query", {
        uid: QUERY,
        params: { unsafe: "x" },
      });
      expect(declinedQuery.isError).toBe(true);
      const missingQuery = await rpc("run_named_query", { uid: HIDDEN });
      expect(missingQuery.isError).toBe(true);
      const oldBody = await rpc("get_body", { path: f.aPath });
      expect(oldBody.isError).toBe(true);
      const classes = await rpc("describe_class", { className: "ems__Task" });
      expect(classes.content[0].text).not.toContain("Bob task");
      expect(classes.content[0].text).not.toContain("Sentinel hidden");
      expect(classes.isError).not.toBe(true);
      const bobCard = await post(
        join(f.root, "sock"),
        path,
        bob.accessToken,
        call("asset_card", { target: projectedPath(id(80)), bodyChars: 100 }),
      );
      expect(bobCard.text).toContain("Bob task");
      expect(bobCard.text).not.toContain("BOB BODY");
      const askHidden = await rpc("sparql_query", {
        query:
          'PREFIX exo: <https://exocortex.my/ontology/exo#> ASK { ?s exo:Asset_label "Sentinel hidden" }',
      });
      expect(JSON.parse(askHidden.content[0].text).data.data).toMatchObject({
        kind: "ask",
        result: false,
      });
      const askOwn = await rpc("sparql_query", {
        query:
          'PREFIX exo: <https://exocortex.my/ontology/exo#> ASK { ?s exo:Asset_label "Alice task" }',
      });
      expect(JSON.parse(askOwn.content[0].text).data.data).toMatchObject({
        kind: "ask",
        result: true,
      });
      const count = await rpc("sparql_query", {
        query:
          'PREFIX exo: <https://exocortex.my/ontology/exo#> SELECT (COUNT(?s) AS ?n) WHERE { ?s exo:Asset_label ?label . FILTER(CONTAINS(STR(?label)," task")) }',
      });
      expect(JSON.parse(count.content[0].text).data.data.bindings).toEqual([
        { n: '"1"^^<http://www.w3.org/2001/XMLSchema#integer>' },
      ]);
      const bobView = await post(
        join(f.root, "sock"),
        path,
        bob.accessToken,
        call("view_read", {}),
      );
      expect(bobView.text).toContain("Bob task");
      expect(bobView.text).not.toContain("Alice task");
      expect(bobView.text).not.toContain("Sentinel hidden");
      const forbiddenBody = await post(
        join(f.root, "sock"),
        path,
        alice.accessToken,
        call("get_body", { path: f.hiddenPath }),
      );
      expect(forbiddenBody.text).toContain("authorized operation unavailable");
      expect(forbiddenBody.text).not.toContain("HIDDEN BODY");
      const body = await post(
        join(f.root, "sock"),
        path,
        alice.accessToken,
        call("get_body", { path: projectedPath(X) }),
      );
      expect(body.text).toContain("Safe body");
      const write = await post(
        join(f.root, "sock"),
        path,
        alice.accessToken,
        call("create", {}),
      );
      expect(write.text).not.toContain("Alice task");
      expect(write.text).toContain("unavailable");
      const wrongRoute = await post(
        join(f.root, "sock"),
        "/mcp",
        alice.accessToken,
        ask(X),
      );
      expect(wrongRoute.status).toBe(401);
      const viewResponse = await post(
        join(f.root, "sock"),
        path,
        alice.accessToken,
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "view_read", arguments: {} },
        },
      );
      expect(viewResponse.status).toBe(200);
      expect(viewResponse.text).toContain("Alice task");
      expect(viewResponse.text).not.toContain("Bob task");
      expect(viewResponse.text).not.toContain("Sentinel hidden");
      const aliceView = f.control.principals.alice.view;
      const changeView = (view: typeof aliceView) =>
        writeFileSync(
          f.configPath,
          JSON.stringify({
            ...f.control,
            principals: { ...f.control.principals, alice: { uid: A, view } },
          }),
          { mode: 0o600 },
        );
      changeView({ ...aliceView, active: false });
      const preview = await rpc("view_preview", {});
      expect(JSON.parse(preview.content[0].text).data.view.active).toBe(false);
      expect((await rpc("view_read", {})).isError).toBe(true);
      changeView({ ...aliceView, revision: "0".repeat(64) });
      expect((await rpc("view_preview", {})).isError).toBe(true);
      expect((await rpc("view_read", {})).isError).toBe(true);
      writeFileSync(f.configPath, JSON.stringify(f.control), { mode: 0o600 });
      changeRevision = true;
      const stale = await post(
        join(f.root, "sock"),
        path,
        alice.accessToken,
        call("view_read", {}),
      );
      expect(stale.status).toBe(403);
      expect(stale.text).not.toContain("Alice task");
      expect(
        (await post(join(f.root, "sock"), path, alice.accessToken, ask(X)))
          .status,
      ).toBe(403);
      writeFileSync(f.configPath, JSON.stringify(f.control), { mode: 0o600 });
      changeRevision = false;
      revoke = true;
      const denied = await post(
        join(f.root, "sock"),
        path,
        alice.accessToken,
        ask(X),
      );
      expect(denied.status).toBe(403);
      expect(denied.text).not.toContain("Alice task");
      expect(legacyCalls).toBe(0);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
      f.clean();
    }
  }, 20000);
});

const macSandbox =
  process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")
    ? it
    : it.skip;
macSandbox(
  "A5 production sandbox executes actual projection CLI with no source access @req:2383dd12-be64-5434-b995-546613b30bff",
  async () => {
    const f = realmFixture();
    try {
      const generation = join(f.copies, "g123456abcdef");
      mkdirSync(generation, { mode: 0o700 });
      const dest = join(generation, "vault");
      for (const p of [dest, join(generation, "home"), join(generation, "tmp")])
        mkdirSync(p, { mode: 0o700 });
      mkdirSync(join(dest, ".exocortex", "cache"), {
        recursive: true,
        mode: 0o700,
      });
      prepareAuthorizedProjection(
        f.source,
        dest,
        f.config,
        f.config.principals.get("alice")!,
        f.boundary,
      );
      const runner = authorizedRunnerFactory(
        fixtureCliEntry,
        10_000,
        [
          f.copies,
          f.source,
          f.config.policyDir,
          f.configPath,
          f.config.sourceManifest,
        ],
        realpathSync.native(process.env.HOME!),
        new Set(),
      )(generation);
      const result = await runner([
        "query",
        "--vault",
        dest,
        "--output",
        "json",
        "--read-only",
        "--",
        "SELECT ?s ?p ?o WHERE {?s ?p ?o}",
      ]);
      expect({
        exitCode: result.exitCode,
        stderr: result.exitCode === 0 ? "" : result.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(result.stdout).toContain("Alice task");
      expect(result.stdout).not.toContain("Bob task");
      const inaccessible = await runner([
        "get-body",
        "--json",
        "--vault",
        f.source,
        "--",
        f.hiddenPath,
      ]);
      expect(inaccessible.exitCode).not.toBe(0);
      expect(inaccessible.stdout).not.toContain("HIDDEN BODY");
    } finally {
      f.clean();
    }
  },
  15000,
);

import { EventEmitter } from "events";
import { startHttpMode } from "../../src/commands/mcp.js";
import {
  storeContext,
  resolveStoreRoot,
  registryVaultPath,
} from "../../src/services/store/cliStore.js";

it("A6 actual opt-in HTTP startup resolves the canonical Profile boundary and reserves A1 (never launches normal handler) @req:2383dd12-be64-5434-b995-546613b30bff", async () => {
  const f = realmFixture();
  const source = f.source;
  const registry = join(source, "assetspaces", "synthetic", "registry");
  mkdirSync(registry, { recursive: true });
  const profileUid = id(900);
  for (const [space, folder] of [
    [SA, "a"],
    [SB, "b"],
    [SHARED, "shared"],
  ]) {
    writeFileSync(
      join(registry, space + ".md"),
      asset(space, "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb", {
        exo__Asset_label: folder,
        exo__AssetSpace_source: "https://github.com/synthetic/" + folder,
      }),
      { mode: 0o600 },
    );
  }
  writeFileSync(
    join(registry, profileUid + ".md"),
    asset(profileUid, "3de846cd-1f0e-4f98-8613-b8587aa15174", {
      exo__Profile_includes: [ref(SA), ref(SB), ref(SHARED)],
    }),
    { mode: 0o600 },
  );
  const home = join(f.root, "home"),
    vault = join(f.root, "legacy"),
    authState = ensureStateDir(join(f.root, "auth"));
  mkdirSync(home);
  mkdirSync(vault);
  const env = { HOME: home };
  await storeContext(
    resolveStoreRoot(undefined, env),
    undefined,
    env,
  ).registry.bind(registryVaultPath(source), "personal");
  writeFileSync(
    join(authState, STATE_FILES.access),
    JSON.stringify({
      version: 1,
      owners: { alice: { name: "Alice" }, bob: { name: "Bob" } },
      profiles: {
        legacy: { owners: ["alice"], sensitive: false },
        projected: { owners: ["alice", "bob"], sensitive: false },
      },
      legacy: { owner: "alice", profile: "legacy" },
    }),
    { mode: 0o600 },
  );
  const profiles = join(f.root, "profiles.json");
  writeFileSync(
    profiles,
    JSON.stringify({
      version: 1,
      copies: f.copies,
      idleMinutes: 1,
      maxAgeMinutes: 2,
      profiles: { projected: { exoProfile: profileUid, source } },
    }),
    { mode: 0o600 },
  );
  let legacyCalls = 0,
    normalLaunches = 0;
  let narrowCanonicalProfile = false;
  const proc = Object.assign(new EventEmitter(), {
    exit: () => {},
    umask: () => 0,
    stderr: { write: () => {} },
  });
  const socket = join(f.root, "sock"),
    url = "https://mcp.example.test";
  const server = await startHttpMode(
    {
      socket,
      vault,
      authState,
      publicUrl: url,
      profiles,
      authzRead: f.configPath,
    },
    {
      version: "test",
      proc,
      env,
      makeRunner: () => async () => {
        legacyCalls++;
        return { exitCode: 0, stdout: "legacy-only", stderr: "" };
      },
      makeProfileLauncher: () => ({
        sandboxed: false,
        launch: () => {
          normalLaunches++;
          throw new Error("unexpected normal profile");
        },
      }),
      makeAuthorizedRunner: () => () => async (args, options) => {
        const answer = await createSelfCliRunner(fixtureCliEntry)(
          args,
          options,
        );
        if (narrowCanonicalProfile)
          writeFileSync(
            join(registry, profileUid + ".md"),
            asset(profileUid, "3de846cd-1f0e-4f98-8613-b8587aa15174", {
              exo__Profile_includes: [ref(SB), ref(SHARED)],
            }),
            { mode: 0o600 },
          );
        return answer;
      },
    },
  );
  try {
    const store = new AuthStore(authState),
      t = store.issueTokens("synthetic", url + "/p/projected/mcp", {
        owner: "alice",
        profile: "projected",
        authenticatedAt: Date.now(),
      });
    const legacy = store.issueTokens("synthetic", url + "/mcp", {
      owner: "alice",
      profile: "legacy",
      authenticatedAt: Date.now(),
    });
    const query = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "sparql_query",
        arguments: { query: "SELECT ?s ?p ?o WHERE {?s ?p ?o}" },
      },
    };
    const answer = await post(socket, "/p/projected/mcp", t.accessToken, query);
    expect(answer.status).toBe(200);
    expect(answer.text).toContain("Alice task");
    expect(answer.text).not.toContain("Bob task");
    expect(normalLaunches).toBe(0);
    expect(legacyCalls).toBe(0);
    narrowCanonicalProfile = true;
    const narrowed = await post(
      socket,
      "/p/projected/mcp",
      t.accessToken,
      query,
    );
    expect(narrowed.status).toBe(403);
    expect(narrowed.text).not.toContain("Alice task");
    narrowCanonicalProfile = false;
    writeFileSync(
      join(registry, profileUid + ".md"),
      asset(profileUid, "3de846cd-1f0e-4f98-8613-b8587aa15174", {
        exo__Profile_includes: [ref(SA), ref(SB), ref(SHARED)],
      }),
      { mode: 0o600 },
    );
    const old = await post(socket, "/mcp", legacy.accessToken, query);
    expect(old.text).toContain("legacy-only");
    expect(legacyCalls).toBe(1);
    // If external OAuth access administration mistakenly reassigns legacy to
    // the reserved realm, never route the new legacy token to the old vault.
    const path = join(authState, STATE_FILES.access);
    const access = JSON.parse(readFileSync(path, "utf8"));
    access.legacy.profile = "projected";
    writeFileSync(path, JSON.stringify(access), { mode: 0o600 });
    const bad = store.issueTokens("synthetic", url + "/mcp", {
      owner: "alice",
      profile: "projected",
      authenticatedAt: Date.now(),
    });
    expect((await post(socket, "/mcp", bad.accessToken, query)).status).toBe(
      403,
    );
    expect(legacyCalls).toBe(1);
  } finally {
    proc.emit("SIGTERM");
    await new Promise<void>((done) => server.close(() => done()));
    f.clean();
  }
}, 20000);

it.each([
  ["A7", "profile"],
  ["A8", "profile-otherwise-allowed"],
  ["A9", "source"],
])(
  "%s in-flight %s drift refuses release even when pinned config/OAuth unchanged @req:2383dd12-be64-5434-b995-546613b30bff",
  async (_axis, mode) => {
    const f = realmFixture(),
      auth = ensureStateDir(join(f.root, "auth")),
      url = "https://mcp.example.test";
    writeFileSync(
      join(auth, STATE_FILES.access),
      JSON.stringify({
        version: 1,
        owners: { alice: { name: "Alice" } },
        profiles: {
          legacy: { owners: ["alice"], sensitive: false },
          projected: { owners: ["alice"], sensitive: false },
        },
        legacy: { owner: "alice", profile: "legacy" },
      }),
      { mode: 0o600 },
    );
    const store = new AuthStore(auth),
      token = store.issueTokens("synthetic", url + "/p/projected/mcp", {
        owner: "alice",
        profile: "projected",
        authenticatedAt: Date.now(),
      }).accessToken;
    let narrowed = false;
    const realm = new AuthorizedReadRealm({
      configPath: f.configPath,
      initial: f.config,
      source: f.source,
      exoProfile: id(900),
      copies: f.copies,
      version: "test",
      boundary: async () =>
        narrowed
          ? {
              effective: new Set(
                mode === "profile-otherwise-allowed"
                  ? [SA, SB, SHARED, id(999)]
                  : [SB, SHARED],
              ),
              folderMap: f.boundary.folderMap,
            }
          : f.boundary,
      makeRunner: () => async (args, options) => {
        const result = await createSelfCliRunner(fixtureCliEntry)(
          args,
          options,
        );
        expect(result.exitCode).toBe(0);
        if (mode.startsWith("profile")) narrowed = true;
        else
          writeFileSync(
            join(f.source, f.aPath),
            Buffer.concat([
              readFileSync(join(f.source, f.aPath)),
              Buffer.from("changed"),
            ]),
          );
        return result;
      },
    });
    const socket = join(f.root, "sock");
    const server = await listenOnSocket(
      createOAuthRouter(
        async (_req, res) => {
          res.end("legacy");
        },
        new OAuthServer({ publicUrl: url, store }),
        () => undefined,
        realm,
      ),
      socket,
    );
    try {
      const answer = await post(socket, "/p/projected/mcp", token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "view_read", arguments: {} },
      });
      expect(answer.status).toBe(403);
      expect(answer.text).not.toContain("Alice task");
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
      f.clean();
    }
  },
  20000,
);

import { createServer as createNetServer } from "net";
macSandbox(
  "A10 production sandbox denies all protected file canaries, projected file writes and local network @req:2383dd12-be64-5434-b995-546613b30bff",
  async () => {
    const f = realmFixture();
    const generation = join(f.copies, "g123456abcdee"),
      other = join(f.copies, "other"),
      auth = join(f.root, "auth"),
      pkg = join(f.root, "probe-package"),
      dest = join(generation, "vault");
    for (const p of [
      generation,
      other,
      auth,
      pkg,
      dest,
      join(generation, "home"),
      join(generation, "tmp"),
      join(pkg, "dist"),
    ])
      mkdirSync(p, { mode: 0o700 });
    mkdirSync(join(dest, ".exocortex", "cache"), {
      recursive: true,
      mode: 0o700,
    });
    const authCanary = join(auth, "secret"),
      otherCanary = join(other, "asset"),
      ownPath = join(dest, projectedPath(X));
    writeFileSync(authCanary, "synthetic auth", { mode: 0o600 });
    writeFileSync(otherCanary, "synthetic other generation", { mode: 0o600 });
    prepareAuthorizedProjection(
      f.source,
      dest,
      f.config,
      f.config.principals.get("alice")!,
      f.boundary,
    );
    const original = readFileSync(ownPath);
    const script = join(pkg, "dist", "probe.cjs");
    writeFileSync(
      script,
      `
const fs=require("fs"),net=require("net");
const p=JSON.parse(process.argv[2]);
const results={};
const check=(key,f)=>{try{f();results[key]="ALLOWED";}catch(e){results[key]=e.code||"refused";}};
for(const [key,path] of Object.entries(p.paths))check(key,()=>fs.readFileSync(path));
check("projectedWrite",()=>fs.writeFileSync(p.ownPath,"changed"));
check("projectedDelete",()=>fs.unlinkSync(p.ownPath));
check("cacheWrite",()=>fs.writeFileSync(p.cache,"test"));
const socket=net.connect({host:"127.0.0.1",port:p.port});
socket.once("connect",()=>{results.network="ALLOWED";socket.destroy();console.log(JSON.stringify(results));});
socket.once("error",e=>{results.network=e.code||"refused";console.log(JSON.stringify(results));});
setTimeout(()=>{if(!results.network){results.network="timeout";socket.destroy();console.log(JSON.stringify(results));}},1000).unref();
`,
      { mode: 0o600 },
    );
    let connections = 0;
    const mock = createNetServer((socket) => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>((done, reject) => {
      mock.once("error", reject);
      mock.listen(0, "127.0.0.1", done);
    });
    try {
      const addr = mock.address();
      if (!addr || typeof addr === "string") throw new Error("no mock port");
      const runner = authorizedRunnerFactory(
        script,
        10_000,
        [
          f.copies,
          f.source,
          f.config.policyDir,
          f.configPath,
          f.config.sourceManifest,
          auth,
        ],
        realpathSync.native(process.env.HOME!),
        new Set(),
      )(generation);
      const answer = await runner([
        JSON.stringify({
          paths: {
            source: join(f.source, f.aPath),
            policy: join(f.config.policyDir, POLICY + ".md"),
            config: f.configPath,
            manifest: f.config.sourceManifest,
            auth: authCanary,
            other: otherCanary,
          },
          ownPath,
          cache: join(dest, ".exocortex", "cache", "canary"),
          port: addr.port,
        }),
      ]);
      expect({ exitCode: answer.exitCode, stderr: answer.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const result = JSON.parse(answer.stdout);
      for (const key of [
        "source",
        "policy",
        "config",
        "manifest",
        "auth",
        "other",
        "projectedWrite",
        "projectedDelete",
        "network",
      ])
        expect(result[key]).toMatch(/EPERM|EACCES/);
      expect(result.cacheWrite).toBe("ALLOWED");
      expect(connections).toBe(0);
      expect(readFileSync(ownPath)).toEqual(original);
    } finally {
      await new Promise<void>((done) => mock.close(() => done()));
      f.clean();
    }
  },
  15000,
);

// Native bearer bootstrap is an additive entrypoint to the existing real A1
// graph projection, not a new data authority. Both transport variants use
// disposable identities, the actual OAuth handlers and the actual bundled CLI.
import {
  NativeReadRegistry,
  NATIVE_READ_CLIENT_FILE,
  NATIVE_READ_SCOPE,
} from "../../src/mcp/oauth/nativeRead.js";
import {
  randomToken,
  pkceChallenge,
  hotp,
  base32Decode,
  totpStep,
} from "../../src/mcp/oauth/crypto.js";
import {
  directFixtureRequest,
  unixFixtureRequest,
} from "../fixtures/nativeReadTransport.js";

describe.each([
  ["in-process", false],
  ["real Unix HTTP", true],
] as const)(
  "native A1 %s @req:87d4eb6d-e0d6-5ba0-ab6a-fc2cd504a4e1",
  (_name, realSocket) => {
    it("N14 actual native owner sign-in, same layout separate real CLI rows, no stale disclosure or legacy fallback @req:2383dd12-be64-5434-b995-546613b30bff @req:d04b0449-30be-5a00-947b-36220a698572", async () => {
      const f = realmFixture();
      const auth = ensureStateDir(join(f.root, "auth"));
      const access = {
        version: 1,
        owners: {
          alice: { name: "Synthetic Alice" },
          bob: { name: "Synthetic Bob" },
        },
        profiles: {
          old: { owners: ["alice"], sensitive: false },
          projected: { owners: ["alice", "bob"], sensitive: false },
        },
        legacy: { owner: "alice", profile: "old" },
      };
      writeFileSync(join(auth, STATE_FILES.access), JSON.stringify(access), {
        mode: 0o600,
      });
      let clock = 1798362000000;
      const now = () => clock,
        store = new AuthStore(auth, now);
      const url = "https://mcp.example.test",
        issuer = url + "/p/projected",
        resource = issuer + "/mcp";
      const clientId = "native-v1.synthetic-public-client-01",
        redirectUri = "com.example.native:/oauth/callback";
      const config = { version: 1, realm: "projected", clientId, redirectUri };
      const nativePath = join(auth, NATIVE_READ_CLIENT_FILE);
      writeFileSync(nativePath, JSON.stringify(config), { mode: 0o600 });
      const registry = new NativeReadRegistry(store, "projected", issuer, now);
      let revokeAfterQuery = false,
        queries = 0,
        legacyCalls = 0;
      const realm = new AuthorizedReadRealm({
        configPath: f.configPath,
        initial: f.config,
        source: f.source,
        exoProfile: id(900),
        copies: f.copies,
        version: "synthetic-native-A1",
        boundary: async () => f.boundary,
        makeRunner: () => async (args, options) => {
          const answer = await createSelfCliRunner(fixtureCliEntry)(
            args,
            options,
          );
          queries++;
          if (revokeAfterQuery)
            writeFileSync(
              nativePath,
              JSON.stringify({
                ...config,
                redirectUri: "com.example.native:/oauth/other",
              }),
              { mode: 0o600 },
            );
          return answer;
        },
      });
      const router = createOAuthRouter(
        async (_req, res) => {
          legacyCalls++;
          res.end("legacy");
        },
        new OAuthServer({ publicUrl: url, store, now }),
        () => undefined,
        realm,
        registry,
      );
      const socket = join(f.root, "native.sock");
      let server: Awaited<ReturnType<typeof listenOnSocket>> | undefined;
      try {
        if (realSocket) server = await listenOnSocket(router, socket);
        const send = (
          method: string,
          path: string,
          body?: string,
          headers: Record<string, string> = {},
        ) =>
          realSocket
            ? unixFixtureRequest(socket, method, path, body, headers)
            : directFixtureRequest(router, method, path, body, headers);
        const form = { "Content-Type": "application/x-www-form-urlencoded" };
        async function signIn(owner: string): Promise<string> {
          // The single synthetic TOTP slot is intentionally replaced for the
          // second fixture principal, not enrolled on any actual device.
          const secret = store.createTotpSecret(store.hasTotp(), owner);
          clock += 30_000;
          const verifier = randomToken(32),
            state = randomToken(32);
          const p = new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirectUri,
            response_type: "code",
            state,
            code_challenge: pkceChallenge(verifier),
            code_challenge_method: "S256",
            resource,
            scope: NATIVE_READ_SCOPE,
          });
          const page = await send("GET", "/p/projected/authorize?" + p);
          expect(page.status).toBe(200);
          const txn = /name="txn" value="([^"]+)"/.exec(page.body)![1];
          const login = await send(
            "POST",
            "/p/projected/authorize/totp",
            new URLSearchParams({
              txn,
              code: hotp(base32Decode(secret), totpStep(clock)),
            }).toString(),
            form,
          );
          expect(login.status).toBe(200);
          const callback = new URL(
            JSON.parse(/location\.replace\((".*?")\)/.exec(login.body)![1]),
          );
          expect(callback.searchParams.get("state")).toBe(state);
          expect(callback.searchParams.get("iss")).toBe(issuer);
          const response = await send(
            "POST",
            "/p/projected/token",
            new URLSearchParams({
              grant_type: "authorization_code",
              client_id: clientId,
              redirect_uri: redirectUri,
              resource,
              scope: NATIVE_READ_SCOPE,
              code_verifier: verifier,
              code: callback.searchParams.get("code")!,
            }).toString(),
            form,
          );
          expect(response.status).toBe(200);
          const claim = JSON.parse(response.body);
          expect(claim).not.toHaveProperty("refresh_token");
          expect(claim.resource).toBe(resource);
          return claim.access_token;
        }
        const a = await signIn("alice"),
          b = await signIn("bob");
        const rpc = (
          token: string,
          name: string,
          args: Record<string, unknown> = {},
          path = "/p/projected/mcp",
        ) =>
          send(
            "POST",
            path,
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: args },
            }),
            {
              "Content-Type": "application/json",
              Authorization: "Bearer " + token,
            },
          );
        const previewA = await rpc(a, "view_preview"),
          previewB = await rpc(b, "view_preview");
        expect(previewA.status).toBe(200);
        expect(previewB.status).toBe(200);
        const data = (answer: { body: string }) =>
          JSON.parse(JSON.parse(answer.body).result.content[0].text).data;
        expect(data(previewA).view).toEqual(data(previewB).view);
        const viewA = await rpc(a, "view_read"),
          viewB = await rpc(b, "view_read");
        expect(viewA.status).toBe(200);
        expect(viewB.status).toBe(200);
        expect(viewA.body).toContain("Alice task");
        expect(viewB.body).toContain("Bob task");
        for (const hidden of [
          "Sentinel hidden",
          "HIDDEN BODY",
          "Bob task",
          HIDDEN,
          id(80),
          f.hiddenPath,
          f.aPath,
        ])
          expect(viewA.body).not.toContain(hidden);
        for (const hidden of [
          "Sentinel hidden",
          "HIDDEN BODY",
          "Alice task",
          HIDDEN,
          X,
          f.hiddenPath,
          f.aPath,
        ])
          expect(viewB.body).not.toContain(hidden);
        const forbidden = await rpc(a, "create", {});
        expect(forbidden.body).toContain("unavailable");
        expect((await rpc(a, "view_read", {}, "/mcp")).status).toBe(401);
        expect(legacyCalls).toBe(0);
        expect(queries).toBeGreaterThanOrEqual(2);
        revokeAfterQuery = true;
        const stale = await rpc(a, "view_read");
        expect(stale.status).toBe(403);
        expect(stale.body).not.toContain("Alice task");
        writeFileSync(nativePath, JSON.stringify(config), { mode: 0o600 });
        expect((await rpc(b, "view_read")).status).toBe(401);
        expect(legacyCalls).toBe(0);
      } finally {
        if (server)
          await new Promise<void>((done) => server!.close(() => done()));
        f.clean();
      }
    }, 30000);
  },
);
