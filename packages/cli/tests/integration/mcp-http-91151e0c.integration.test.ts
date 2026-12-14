/**
 * Requirement 91151e0c — `exocortex mcp --http`: a read-only tool set over
 * Streamable HTTP on a unix socket (phase F1b of the read-only connector).
 *
 * The transport runs for real (an HTTP server on a socket in a temp dir); the
 * wrapped CLI is a PROCESS boundary, so a fake runner records the argv. The
 * process-group timeout and the child environment are checked with the real
 * runner over small scripts.
 *
 * Axis ids come first in every title (the mutant driver keys on them).
 */
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync, statSync, readFileSync, existsSync, chmodSync } from "fs";
import { join } from "path";
import { request, type Server } from "http";
import { spawn } from "child_process";

import { McpServer, type JsonRpcResponse, type McpToolResult, type ReadCallLogEntry } from "../../src/mcp/McpServer.js";
import { createGroupKillingCliRunner, TIMED_OUT_EXIT_CODE, ABORTED_EXIT_CODE, type CliRunResult } from "../../src/mcp/cliRunner.js";
import { createMcpHttpHandler, listenOnSocket, REQUEST_TIMEOUT_MS, HEADERS_TIMEOUT_MS, MAX_CONNECTIONS } from "../../src/mcp/httpTransport.js";
import { EventEmitter } from "events";
import { request as rawRequest } from "http";
import { MAX_ANSWER_CHARS, capAnswer } from "../../src/mcp/answerCap.js";
import { READ_TOOLS, DEFAULT_MAX_ROWS } from "../../src/mcp/readTools.js";
import { httpModeSettings, startHttpMode } from "../../src/commands/mcp.js";
import { AuthStore } from "../../src/mcp/oauth/authState.js";

/** Public URL and protected resource of the HTTP mode in these axes (req 4153eb29 put OAuth in front of /mcp). */
const PUBLIC_URL = "https://mcp.example.test";
const RESOURCE = `${PUBLIC_URL}/mcp`;

/** An access token for the server started on `authState`, issued straight into its store. */
function bearer(authState: string): Record<string, string> {
  return { Authorization: `Bearer ${new AuthStore(authState).issueTokens("test-client", RESOURCE).accessToken}` };
}

const REQ = "91151e0c-61ca-4c96-90d5-cdd9c24a40d3";
void REQ;

let root: string;
let vault: string;
let outside: string;

beforeAll(() => {
  root = mkdtempSync(join("/tmp", "mh-"));
  vault = join(root, "vault");
  outside = join(root, "outside");
  mkdirSync(join(vault, "notes"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(vault, "notes", "a.md"), "---\nexo__Asset_uid: a\n---\nbody\n");
  writeFileSync(join(outside, "secret.md"), "secret\n");
  symlinkSync(outside, join(vault, "escape"));
  symlinkSync(join(outside, "secret.md"), join(vault, "notes", "leak.md"));
  // A sibling directory whose name starts with the vault's name is still outside it.
  mkdirSync(`${vault}-other`, { recursive: true });
  writeFileSync(join(`${vault}-other`, "x.md"), "other\n");
  symlinkSync(join(`${vault}-other`, "x.md"), join(vault, "notes", "sibling.md"));
});

/**
 * Pid files of the stand-in CLI scripts. A mutant that breaks the group kill
 * leaves their processes running; afterAll kills whatever is still alive.
 */
const reapLater: string[] = [];

afterAll(() => {
  for (const file of reapLater) {
    if (!existsSync(file)) continue;
    for (const pid of readFileSync(file, "utf8").split(/\s+/).filter(Boolean).map(Number)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  rmSync(root, { recursive: true, force: true });
});

interface Recorded {
  calls: string[][];
  log: ReadCallLogEntry[];
}

function readServer(result: Partial<CliRunResult> = {}, runCli?: (args: readonly string[]) => Promise<CliRunResult>) {
  const recorded: Recorded = { calls: [], log: [] };
  const server = new McpServer({
    runCli:
      runCli ??
      (async (args) => {
        recorded.calls.push([...args]);
        return { stdout: result.stdout ?? "{}", stderr: result.stderr ?? "", exitCode: result.exitCode ?? 0 };
      }),
    version: "9.9.9",
    readOnly: { vault, log: (entry) => recorded.log.push(entry) },
  });
  return { server, recorded };
}

async function callTool(server: McpServer, name: string, args: unknown): Promise<McpToolResult> {
  const response = (await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args as Record<string, unknown> },
  })) as JsonRpcResponse;
  return response.result as McpToolResult;
}

interface HttpAnswer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function http(socketPath: string, method: string, body?: string, headers: Record<string, string> = {}): Promise<HttpAnswer> {
  return new Promise((resolvePromise, reject) => {
    const req = request({ socketPath, path: "/mcp", method, headers: { "Content-Type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function withHttp<T>(server: McpServer, fn: (socket: string) => Promise<T>, options = {}): Promise<T> {
  const socket = join(mkdtempSync(join(root, "s-")), "mcp.sock");
  const listening: Server = await listenOnSocket(createMcpHttpHandler(server, options), socket);
  try {
    return await fn(socket);
  } finally {
    await new Promise<void>((done) => listening.close(() => done()));
  }
}

const rpc = (id: number, method: string, params?: unknown): string => JSON.stringify({ jsonrpc: "2.0", id, method, params });

describe("exocortex mcp --http — Streamable HTTP transport", () => {
  it(`H1 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 POST initialize answers JSON with protocol version 2025-06-18`, async () => {
    const { server } = readServer();
    await withHttp(server, async (socket) => {
      const answer = await http(socket, "POST", rpc(1, "initialize", {}));
      expect(answer.status).toBe(200);
      expect(String(answer.headers["content-type"])).toContain("application/json");
      expect(JSON.parse(answer.body).result.protocolVersion).toBe("2025-06-18");
    });
  });

  it(`H2 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a notification and a client response are answered 202 with no body`, async () => {
    const { server } = readServer();
    await withHttp(server, async (socket) => {
      const note = await http(socket, "POST", JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      expect(note.status).toBe(202);
      expect(note.body).toBe("");
      const reply = await http(socket, "POST", JSON.stringify({ jsonrpc: "2.0", id: 4, result: {} }));
      expect(reply.status).toBe(202);
      expect(reply.body).toBe("");
    });
  });

  it(`H3 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 GET and DELETE are answered 405 with Allow: POST`, async () => {
    const { server } = readServer();
    await withHttp(server, async (socket) => {
      for (const method of ["GET", "DELETE"]) {
        const answer = await http(socket, method);
        expect(answer.status).toBe(405);
        expect(answer.headers.allow).toBe("POST");
      }
    });
  });

  it(`H4 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a body over the limit is answered 413 and runs nothing`, async () => {
    const { server, recorded } = readServer();
    await withHttp(
      server,
      async (socket) => {
        const big = rpc(1, "tools/call", { name: "search", arguments: { text: "x".repeat(500) } });
        const answer = await http(socket, "POST", big);
        expect(answer.status).toBe(413);
        const small = await http(socket, "POST", rpc(2, "ping"));
        expect(small.status).toBe(200);
      },
      { maxBodyBytes: 200 },
    );
    expect(recorded.calls).toHaveLength(0);
  });

  it(`H5 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 invalid JSON is answered 400 with a JSON-RPC parse error`, async () => {
    const { server } = readServer();
    await withHttp(server, async (socket) => {
      const answer = await http(socket, "POST", "{not json");
      expect(answer.status).toBe(400);
      expect(JSON.parse(answer.body).error.code).toBe(-32700);
    });
  });

  it(`H6 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 an unsupported MCP-Protocol-Version header is answered 400, a supported one is served`, async () => {
    const { server } = readServer();
    await withHttp(server, async (socket) => {
      const bad = await http(socket, "POST", rpc(1, "ping"), { "MCP-Protocol-Version": "1999-01-01" });
      expect(bad.status).toBe(400);
      const good = await http(socket, "POST", rpc(1, "ping"), { "MCP-Protocol-Version": "2025-06-18" });
      expect(good.status).toBe(200);
    });
  });

  it(`H7 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 an unknown method such as server/discover returns method not found`, async () => {
    const { server } = readServer();
    await withHttp(server, async (socket) => {
      const answer = await http(socket, "POST", rpc(3, "server/discover"));
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body).error.code).toBe(-32601);
    });
  });

  it(`H8 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a JSON-RPC batch is refused with 400 and runs nothing`, async () => {
    const { server, recorded } = readServer();
    await withHttp(server, async (socket) => {
      const answer = await http(socket, "POST", `[${rpc(1, "tools/call", { name: "search", arguments: { text: "a" } })}]`);
      expect(answer.status).toBe(400);
      expect(JSON.parse(answer.body).error.message).toMatch(/batches are not supported/);
    });
    expect(recorded.calls).toHaveLength(0);
  });
});

describe("exocortex mcp --http — the socket path", () => {
  it(`H9 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a stale socket file is replaced and the new socket is owner-only`, async () => {
    const dir = mkdtempSync(join(root, "st-"));
    const socket = join(dir, "s.sock");
    const child = spawn(process.execPath, [
      "-e",
      `require("net").createServer().listen(${JSON.stringify(socket)}, () => process.stdout.write("up"))`,
    ]);
    await new Promise<void>((done) => child.stdout.once("data", () => done()));
    child.kill("SIGKILL");
    await new Promise<void>((done) => child.once("exit", () => done()));
    expect(statSync(socket).isSocket()).toBe(true);

    const { server } = readServer();
    const listening = await listenOnSocket(createMcpHttpHandler(server), socket);
    try {
      expect(statSync(socket).mode & 0o777).toBe(0o600);
      const answer = await http(socket, "POST", rpc(1, "ping"));
      expect(answer.status).toBe(200);
    } finally {
      await new Promise<void>((done) => listening.close(() => done()));
    }
  });

  it(`H10 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a regular file at the socket path makes the start fail and stays in place`, async () => {
    const dir = mkdtempSync(join(root, "rf-"));
    const path = join(dir, "not-a-socket");
    writeFileSync(path, "keep me");
    const { server } = readServer();
    await expect(listenOnSocket(createMcpHttpHandler(server), path)).rejects.toThrow(/not a socket/);
    expect(readFileSync(path, "utf8")).toBe("keep me");
  });
});

describe("exocortex mcp --http — read-only tools on the start vault", () => {
  it(`H11 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 tools/list offers exactly the seven read tools`, async () => {
    const { server } = readServer();
    const response = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as JsonRpcResponse;
    const names = (response.result as { tools: { name: string }[] }).tools.map((tool) => tool.name).sort();
    expect(names).toEqual(["asset_card", "describe_class", "get_body", "resolve", "run_named_query", "search", "sparql_query"]);
    expect(READ_TOOLS.every((tool) => !JSON.stringify(tool.inputSchema).includes('"vault"'))).toBe(true);
  });

  it(`H12 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 create_asset and create_effort are refused without running the CLI`, async () => {
    const { server, recorded } = readServer();
    for (const name of ["create_asset", "create_effort"]) {
      const result = await callTool(server, name, { vault, class: "ems__Task", label: "x", command: "c", target: "t" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/Unknown tool/);
    }
    expect(recorded.calls).toHaveLength(0);
  });

  it(`H13 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a vault argument is refused without running the CLI`, async () => {
    const { server, recorded } = readServer();
    for (const [name, args] of [
      ["sparql_query", { query: "ASK {}", vault: "/elsewhere" }],
      ["get_body", { path: "notes/a.md", vault: "/elsewhere" }],
    ] as const) {
      const result = await callTool(server, name, args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/fixed when the server starts/);
    }
    expect(recorded.calls).toHaveLength(0);
  });

  it(`H26 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 malformed arguments are refused without running the CLI`, async () => {
    const { server, recorded } = readServer();
    const cases: [string, unknown, RegExp][] = [
      ["sparql_query", { query: "ASK {}", format: "csv" }, /unknown argument\(s\): format/],
      ["sparql_query", ["ASK {}"], /must be an object/],
      ["sparql_query", {}, /missing required argument: query/],
      ["search", { text: "  " }, /missing required argument: text/],
      ["asset_card", { target: "notes/a.md", bodyChars: 100001 }, /bodyChars/],
      ["asset_card", { target: "notes/a.md", bodyChars: 2.5 }, /bodyChars/],
      ["get_body", {}, /missing required argument: path/],
      ["resolve", {}, /missing required argument: uid/],
      ["describe_class", { className: "" }, /className/],
      ["run_named_query", { uid: "abc", params: { "a b": "1" } }, /params must map names/],
      ["run_named_query", { uid: "abc", params: { day: 5 } }, /params must map names/],
      ["run_named_query", { uid: "abc", params: ["x"] }, /params must be an object/],
    ];
    for (const [name, args, message] of cases) {
      const result = await callTool(server, name, args);
      expect({ name, isError: result.isError }).toEqual({ name, isError: true });
      expect(result.content[0].text).toMatch(message);
    }
    expect(recorded.calls).toHaveLength(0);
  });

  it(`H14 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 every CLI run carries the start vault, then --, then the positional value`, async () => {
    const { server, recorded } = readServer();
    await callTool(server, "sparql_query", { query: "SELECT ?s WHERE { ?s ?p ?o }", maxRows: 5 });
    await callTool(server, "asset_card", { target: "notes/a.md", bodyChars: 100 });
    await callTool(server, "get_body", { path: "notes/a.md" });
    await callTool(server, "resolve", { uid: "0a1b" });
    await callTool(server, "describe_class", { className: "ems__Task" });
    await callTool(server, "describe_class", {});
    await callTool(server, "run_named_query", { uid: "abc", params: { day: "2026-12-13" } });
    expect(recorded.calls).toEqual([
      ["query", "--read-only", "--max-rows", "5", "--output", "json", "--use-cache", "--vault", vault, "--", "SELECT ?s WHERE { ?s ?p ?o }"],
      ["card", "--json", "--use-cache", "--body-chars", "100", "--vault", vault, "--", "notes/a.md"],
      ["get-body", "--json", "--vault", vault, "--", "notes/a.md"],
      ["resolve", "--format", "json", "--partial", "--vault", vault, "--", "0a1b"],
      ["describe-class", "--format", "json", "--use-cache", "--vault", vault, "--", "ems__Task"],
      ["describe-class", "--format", "json", "--use-cache", "--vault", vault, "--"],
      ["run-query", "--format", "json", "--use-cache", "--param", "day=2026-12-13", "--vault", vault, "--", "abc"],
    ]);
  });

  it(`H15 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a string argument starting with - is refused without running the CLI`, async () => {
    const { server, recorded } = readServer();
    const cases: [string, unknown][] = [
      ["sparql_query", { query: "--help" }],
      ["search", { text: "-x" }],
      ["asset_card", { target: "--json" }],
      ["get_body", { path: "-notes/a.md" }],
      ["resolve", { uid: "-1" }],
      ["describe_class", { className: "--use-cache" }],
      ["run_named_query", { uid: "abc", params: { day: "--vault" } }],
      ["run_named_query", { uid: "abc", params: { "-x": "1" } }],
    ];
    for (const [name, args] of cases) {
      const result = await callTool(server, name, args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/starting with -/);
    }
    expect(recorded.calls).toHaveLength(0);
  });

  it(`H16 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 get_body and asset_card refuse paths that are absolute, have empty, . or .. segments, or leave the vault through a symlink`, async () => {
    const { server, recorded } = readServer();
    const bad: [string, RegExp][] = [
      [join(vault, "notes", "a.md"), /absolute path/],
      ["notes/./a.md", /segment/],
      ["notes/../notes/a.md", /segment/],
      ["notes//a.md", /segment/],
      ["escape/secret.md", /outside the vault/],
      ["notes/leak.md", /outside the vault/],
      ["notes/sibling.md", /outside the vault/],
    ];
    for (const [path, message] of bad) {
      for (const [name, args] of [
        ["get_body", { path }],
        ["asset_card", { target: path }],
      ] as const) {
        const result = await callTool(server, name, args);
        expect({ path, name, isError: result.isError }).toEqual({ path, name, isError: true });
        expect(result.content[0].text).toMatch(message);
      }
    }
    expect(recorded.calls).toHaveLength(0);
    // In-vault path and a uid target are run.
    await callTool(server, "get_body", { path: "notes/a.md" });
    await callTool(server, "asset_card", { target: "0e0e0e0e-1111-4222-8333-444455556666" });
    expect(recorded.calls).toHaveLength(2);
  });

  it(`H17 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 sparql_query and search run query --read-only with a row budget; search escapes its text`, async () => {
    const { server, recorded } = readServer();
    await callTool(server, "sparql_query", { query: "ASK {}" });
    await callTool(server, "search", { text: 'a "quoted" \\ text\nnext\tcol\rend' });
    expect(recorded.calls[0].slice(0, 4)).toEqual(["query", "--read-only", "--max-rows", String(DEFAULT_MAX_ROWS)]);
    expect(recorded.calls[1].slice(0, 4)).toEqual(["query", "--read-only", "--max-rows", String(DEFAULT_MAX_ROWS)]);
    expect(recorded.calls[1][recorded.calls[1].length - 1]).toContain('LCASE("a \\"quoted\\" \\\\ text\\nnext\\tcol\\rend")');
    for (const maxRows of [0, 2001, 1.5, "10"]) {
      const result = await callTool(server, "sparql_query", { query: "ASK {}", maxRows });
      expect(result.isError).toBe(true);
    }
    expect(recorded.calls).toHaveLength(2);
  });

  it(`H18 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a CLI refusal reaches the client as a tool error with the exit code`, async () => {
    const { server } = readServer({ exitCode: 2, stderr: "--read-only refuses CONSTRUCT" });
    const result = await callTool(server, "sparql_query", { query: "CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("exited 2");
    expect(result.content[0].text).toContain("refuses CONSTRUCT");
  });
});

describe("exocortex mcp --http — answer size", () => {
  it(`H19 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a long answer is one valid JSON document of at most 140000 characters with whole rows dropped and truncated: true`, async () => {
    const bindings = Array.from({ length: 4000 }, (_, i) => ({ l: `row ${i} ${"x".repeat(60)}` }));
    const stdout = JSON.stringify({ success: true, data: { count: 4000, bindings, limited: false } }, null, 2);
    const { server } = readServer({ stdout });
    const result = await callTool(server, "sparql_query", { query: "SELECT ?l WHERE { ?s ?p ?l }" });
    const text = result.content[0].text;
    expect(text.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS);
    const answer = JSON.parse(text);
    expect(answer.truncated).toBe(true);
    const kept = answer.data.data.bindings as { l: string }[];
    expect(kept.length).toBeGreaterThan(100);
    expect(kept.length).toBeLessThan(4000);
    expect(kept).toEqual(bindings.slice(0, kept.length));
  });

  it(`H20 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a short answer is whole with truncated: false; long text keeps whole lines; one huge literal is still capped`, async () => {
    expect(JSON.parse(capAnswer('{"a":1}'))).toEqual({ data: { a: 1 }, truncated: false });

    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i} ${"y".repeat(40)}`);
    const textAnswer = capAnswer(lines.join("\n"));
    expect(textAnswer.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS);
    const parsedText = JSON.parse(textAnswer);
    expect(parsedText.truncated).toBe(true);
    const keptLines = (parsedText.data as string).split("\n");
    expect(keptLines).toEqual(lines.slice(0, keptLines.length));
    expect(keptLines.length).toBeGreaterThan(1000);

    expect(JSON.parse(capAnswer('📦 Loading vault...\n✅ Loaded\n{"classes":["ems__Task"]}'))).toEqual({
      data: { classes: ["ems__Task"] },
      truncated: false,
    });

    const noRows = capAnswer(JSON.stringify({ success: true, data: { text: "w".repeat(300000) } }));
    expect(noRows.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS);
    expect(JSON.parse(noRows).truncated).toBe(true);

    const huge = JSON.stringify({ success: true, data: { bindings: [{ l: "z".repeat(300000) }] } });
    const hugeAnswer = capAnswer(huge);
    expect(hugeAnswer.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS);
    expect(JSON.parse(hugeAnswer).truncated).toBe(true);
  });
});

describe("exocortex mcp --http — load is bounded", () => {
  it(`H21 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a third concurrent tool call is answered 429 and runs nothing; the slot frees after a call ends`, async () => {
    const releases: (() => void)[] = [];
    let started = 0;
    const runCli = (): Promise<CliRunResult> =>
      new Promise((done) => {
        started++;
        releases.push(() => done({ stdout: "{}", stderr: "", exitCode: 0 }));
      });
    const { server } = readServer({}, runCli);
    await withHttp(server, async (socket) => {
      const call = (id: number) => http(socket, "POST", rpc(id, "tools/call", { name: "search", arguments: { text: "a" } }));
      const first = call(1);
      const second = call(2);
      while (started < 2) await new Promise((r) => setTimeout(r, 5));
      const third = await call(3);
      expect(third.status).toBe(429);
      expect(started).toBe(2);
      const ping = await http(socket, "POST", rpc(9, "ping"));
      expect(ping.status).toBe(200);
      releases.shift()!();
      expect((await first).status).toBe(200);
      const fourth = call(4);
      while (started < 3) await new Promise((r) => setTimeout(r, 5));
      releases.forEach((release) => release());
      expect((await second).status).toBe(200);
      expect((await fourth).status).toBe(200);
    });
  });

  it(`H22 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a call longer than the timeout has its whole process group killed and returns a tool error`, async () => {
    const dir = mkdtempSync(join(root, "to-"));
    const pidFile = join(dir, "grandchild.pid");
    const script = join(dir, "slow.cjs");
    writeFileSync(
      script,
      [
        'const { spawn } = require("child_process");',
        'const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
        `require("fs").writeFileSync(${JSON.stringify(pidFile + ".self")}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    reapLater.push(pidFile, pidFile + ".self");
    const runner = createGroupKillingCliRunner(script, { timeoutMs: 700 });
    const result = await runner(["query"]);
    expect(result.exitCode).toBe(TIMED_OUT_EXIT_CODE);
    expect(result.stderr).toMatch(/timed out/);
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(grandchild, 0)).toThrow();

    const { server } = readServer({}, runner);
    const tool = await callTool(server, "search", { text: "a" });
    expect(tool.isError).toBe(true);
    expect(tool.content[0].text).toContain(`exited ${TIMED_OUT_EXIT_CODE}`);
  });
});

describe("exocortex mcp --http — output ceiling", () => {
  it(`H27 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 an output larger than the buffer kills the process group and fails the run`, async () => {
    const dir = mkdtempSync(join(root, "ob-"));
    const script = join(dir, "loud.cjs");
    writeFileSync(script, 'process.stdout.write("x".repeat(1000));\n');
    const runner = createGroupKillingCliRunner(script, { timeoutMs: 10_000, maxBufferBytes: 100 });
    const result = await runner([]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/buffer limit/);
    expect(result.stdout).toBe("");
  });
});

describe("exocortex mcp --http — child environment and journal", () => {
  it(`H23 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 the child gets no EXOCORTEX_SPARQL_SERVICE and the argument vector verbatim`, async () => {
    const dir = mkdtempSync(join(root, "env-"));
    const script = join(dir, "env.cjs");
    writeFileSync(
      script,
      'process.stdout.write(JSON.stringify({ service: process.env.EXOCORTEX_SPARQL_SERVICE ?? "absent", keep: process.env.KEEP_ME ?? "absent", argv: process.argv.slice(2) }));\n',
    );
    const runner = createGroupKillingCliRunner(script, {
      timeoutMs: 10_000,
      env: { ...process.env, EXOCORTEX_SPARQL_SERVICE: "on", KEEP_ME: "yes" },
    });
    const result = await runner(["query", "--", "$(id) `x`"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ service: "absent", keep: "yes", argv: ["query", "--", "$(id) `x`"] });
  });

  it(`H24 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 the journal names tool, duration, size and outcome but no argument value`, async () => {
    const { server, recorded } = readServer({ stdout: '{"ok":true}' });
    await callTool(server, "sparql_query", { query: "SELECT ?secretMarker WHERE { ?s ?p ?o }" });
    await callTool(server, "get_body", { path: "/etc/secretMarker" });
    await callTool(server, "nope", {});
    expect(recorded.log.map((entry) => [entry.tool, entry.outcome])).toEqual([
      ["sparql_query", "ok"],
      ["get_body", "refused"],
      ["<unknown>", "refused"],
    ]);
    for (const entry of recorded.log) {
      expect(Object.keys(entry).sort()).toEqual(["answerChars", "durationMs", "outcome", "tool"]);
      expect(JSON.stringify(entry)).not.toContain("secretMarker");
      expect(entry.answerChars).toBeGreaterThan(0);
    }
  });

  it(`H25 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 the HTTP mode needs a socket, an existing vault directory and a sane timeout`, () => {
    expect(() => httpModeSettings({ vault })).toThrow(/--socket/);
    expect(() => httpModeSettings({ socket: "/tmp/x.sock" })).toThrow(/--vault/);
    expect(() => httpModeSettings({ socket: "/tmp/x.sock", vault: join(root, "missing") })).toThrow(/not a directory/);
    expect(() => httpModeSettings({ socket: "/tmp/x.sock", vault, callTimeout: "0" })).toThrow(/--call-timeout/);
    expect(httpModeSettings({ socket: "/tmp/x.sock", vault, publicUrl: PUBLIC_URL, authState: "/tmp/auth" })).toEqual({
      socket: "/tmp/x.sock",
      vault,
      timeoutMs: 200_000,
      publicUrl: PUBLIC_URL,
      authState: "/tmp/auth",
    });
    expect(existsSync(vault)).toBe(true);
  });
});

/** A CLI stand-in that spawns a grandchild, records its pid, and then runs until killed. */
function slowScript(dir: string): { script: string; pidFile: string } {
  const pidFile = join(dir, "grandchild.pid");
  const script = join(dir, "slow.cjs");
  writeFileSync(
    script,
    [
      'const { spawn } = require("child_process");',
      'const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
      `require("fs").appendFileSync(${JSON.stringify(pidFile + ".all")}, process.pid + " " + g.pid + "\\n");`,
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  reapLater.push(pidFile + ".all");
  return { script, pidFile };
}

async function waitFor(predicate: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > until) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("exocortex mcp --http — review round 1", () => {
  it(`H28 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a client that goes away cancels its call: the process group is killed and the slot frees at once`, async () => {
    const dir = mkdtempSync(join(root, "dc-"));
    const { script, pidFile } = slowScript(dir);
    const runner = createGroupKillingCliRunner(script, { timeoutMs: 60_000 });
    const { server } = readServer({}, runner);
    await withHttp(
      server,
      async (socket) => {
        const start = (id: number) => {
          const req = rawRequest({ socketPath: socket, path: "/mcp", method: "POST", headers: { "Content-Type": "application/json" } });
          req.on("error", () => undefined);
          req.end(rpc(id, "tools/call", { name: "search", arguments: { text: "a" } }));
          return req;
        };
        // The only slot is taken; the client goes away; the group dies.
        const first = start(1);
        await waitFor(() => existsSync(pidFile));
        const grandchild = Number(readFileSync(pidFile, "utf8"));
        first.destroy();
        await waitFor(() => !alive(grandchild));
        rmSync(pidFile);
        // The slot is free again: the next call runs (it is not refused 429).
        const second = start(2);
        await waitFor(() => existsSync(pidFile));
        const secondGrandchild = Number(readFileSync(pidFile, "utf8"));
        second.destroy();
        await waitFor(() => !alive(secondGrandchild));
      },
      { maxConcurrentCalls: 1 },
    );
    const lone = await createGroupKillingCliRunner(script, { timeoutMs: 60_000 })(["x"], { signal: AbortSignal.abort() });
    expect(lone.exitCode).toBe(ABORTED_EXIT_CODE);
  }, 20_000);

  it(`H29 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 SIGTERM kills every running process group, closes the server, removes the socket; the umask is owner-only`, async () => {
    const dir = mkdtempSync(join(root, "sd-"));
    const cleanVault = join(dir, "vault");
    mkdirSync(cleanVault);
    const { script, pidFile } = slowScript(dir);
    const socket = join(dir, "mcp.sock");
    const authState = join(dir, "auth");
    const proc = Object.assign(new EventEmitter(), {
      exitCodes: [] as number[],
      masks: [] as number[],
      exit(code: number) {
        this.exitCodes.push(code);
      },
      umask(mask: number) {
        this.masks.push(mask);
        return 0o022;
      },
      stderr: { write: () => true },
    });
    const listening = await startHttpMode(
      { socket, vault: cleanVault, publicUrl: PUBLIC_URL, authState },
      { version: "t", makeRunner: (running) => createGroupKillingCliRunner(script, { timeoutMs: 60_000, running }), proc },
    );
    expect(proc.masks).toEqual([0o077]);
    expect(["SIGTERM", "SIGINT", "SIGHUP", "exit"].map((event) => proc.listenerCount(event))).toEqual([1, 1, 1, 1]);
    const pending = http(socket, "POST", rpc(1, "tools/call", { name: "search", arguments: { text: "a" } }), bearer(authState)).catch(() => null);
    await waitFor(() => existsSync(pidFile));
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    proc.emit("SIGTERM");
    // Checked at once: a real exit(0) comes before server.close() would remove the file.
    expect(existsSync(socket)).toBe(false);
    await waitFor(() => !alive(grandchild));
    expect(proc.exitCodes).toEqual([0]);
    await pending;
    expect(listening.listening).toBe(false);
  }, 20_000);

  it(`H30 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a vault holding a symbolic link is refused at start`, async () => {
    const proc = Object.assign(new EventEmitter(), { exit() {}, umask: () => 0o022, stderr: { write: () => true } });
    await expect(
      startHttpMode(
        { socket: join(mkdtempSync(join(root, "sl-")), "s.sock"), vault, publicUrl: PUBLIC_URL, authState: join(root, "sl-auth") },
        { version: "t", makeRunner: () => async () => ({ stdout: "", stderr: "", exitCode: 0 }), proc },
      ),
    ).rejects.toThrow(/symbolic links \(.*escape/);
  });

  it(`H31 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 refusals are capped and the journal names only known tools`, async () => {
    const { server, recorded } = readServer();
    const big = "x".repeat(200_000);
    const byName = await callTool(server, big, {});
    expect(byName.isError).toBe(true);
    expect(byName.content[0].text.length).toBeLessThan(500);
    const byKeys = await callTool(server, "search", Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`${big}${i}`, "v"])));
    expect(byKeys.isError).toBe(true);
    expect(byKeys.content[0].text.length).toBeLessThan(2000);
    expect(recorded.log.map((entry) => entry.tool)).toEqual(["<unknown>", "search"]);
    expect(JSON.stringify(recorded.log)).not.toContain("xxxxxxxxxx");
    expect(recorded.calls).toHaveLength(0);
  });

  it(`H32 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 an object without a method and an id of the wrong type are answered 400`, async () => {
    const { server, recorded } = readServer();
    await withHttp(server, async (socket) => {
      expect((await http(socket, "POST", "{}")).status).toBe(400);
      expect((await http(socket, "POST", JSON.stringify({ jsonrpc: "2.0", id: { a: 1 }, method: "ping" }))).status).toBe(400);
      expect((await http(socket, "POST", JSON.stringify({ jsonrpc: "2.0", id: true, method: "tools/call", params: { name: "search", arguments: { text: "a" } } }))).status).toBe(400);
      expect((await http(socket, "POST", JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }))).status).toBe(200);
    });
    expect(recorded.calls).toHaveLength(0);
  });

  it(`H33 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 a socket another server listens on is not taken over`, async () => {
    const { server } = readServer();
    await withHttp(server, async (socket) => {
      await expect(listenOnSocket(createMcpHttpHandler(server), socket)).rejects.toThrow(/another server is listening/);
      expect((await http(socket, "POST", rpc(1, "ping"))).status).toBe(200);
    });
  });

  it(`H34 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 an oversized body is answered 413 before the client finishes sending; request time and connections are bounded`, async () => {
    const { server } = readServer();
    await withHttp(
      server,
      async (socket) => {
        const answer = await new Promise<number>((done, fail) => {
          const req = rawRequest({ socketPath: socket, path: "/mcp", method: "POST", headers: { "Content-Type": "application/json" } }, (res) => {
            done(res.statusCode ?? 0);
            res.resume();
          });
          req.on("error", () => undefined);
          req.write("x".repeat(1000));
          setTimeout(() => fail(new Error("no answer before the body ended")), 3000);
        });
        expect(answer).toBe(413);
      },
      { maxBodyBytes: 200 },
    );
    const socketPath = join(mkdtempSync(join(root, "lim-")), "s.sock");
    const listening = await listenOnSocket(createMcpHttpHandler(server), socketPath);
    try {
      expect([listening.requestTimeout, listening.headersTimeout, listening.maxConnections]).toEqual([REQUEST_TIMEOUT_MS, HEADERS_TIMEOUT_MS, MAX_CONNECTIONS]);
    } finally {
      await new Promise<void>((done) => listening.close(() => done()));
    }
  });
});

describe("exocortex mcp --http — review round 2", () => {
  it(`H35 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 any exit of the server (an uncaught exception included) kills the running process groups`, async () => {
    const dir = mkdtempSync(join(root, "ex-"));
    const cleanVault = join(dir, "vault");
    mkdirSync(cleanVault);
    const { script, pidFile } = slowScript(dir);
    const socket = join(dir, "mcp.sock");
    const authState = join(dir, "auth");
    const proc = Object.assign(new EventEmitter(), { exit() {}, umask: () => 0o022, stderr: { write: () => true } });
    const listening = await startHttpMode(
      { socket, vault: cleanVault, publicUrl: PUBLIC_URL, authState },
      { version: "t", makeRunner: (running) => createGroupKillingCliRunner(script, { timeoutMs: 60_000, running }), proc },
    );
    try {
      const pending = http(socket, "POST", rpc(1, "tools/call", { name: "search", arguments: { text: "a" } }), bearer(authState)).catch(() => null);
      await waitFor(() => existsSync(pidFile));
      const grandchild = Number(readFileSync(pidFile, "utf8"));
      proc.emit("exit");
      await waitFor(() => !alive(grandchild));
      await pending;
    } finally {
      await new Promise<void>((done) => listening.close(() => done()));
    }
  }, 20_000);
});

/** An HTTP request on any path of the socket. */
function httpAt(socketPath: string, method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<HttpAnswer> {
  return new Promise((resolvePromise, reject) => {
    const req = request({ socketPath, path, method, headers: { "Content-Type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe("exocortex mcp --http — the MCP endpoint is /mcp behind OAuth (req 4153eb29)", () => {
  it(`H36 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 the HTTP mode does not start without --public-url`, () => {
    expect(() => httpModeSettings({ socket: "/tmp/x.sock", vault, authState: "/tmp/auth" })).toThrow(/^--http requires --public-url/);
    expect(() => httpModeSettings({ socket: "/tmp/x.sock", vault, publicUrl: " ", authState: "/tmp/auth" })).toThrow(/^--http requires --public-url/);
  });

  it(`H37 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 the HTTP mode does not start without --auth-state`, () => {
    expect(() => httpModeSettings({ socket: "/tmp/x.sock", vault, publicUrl: PUBLIC_URL })).toThrow(/^--http requires --auth-state/);
    expect(() => httpModeSettings({ socket: "/tmp/x.sock", vault, publicUrl: PUBLIC_URL, authState: "" })).toThrow(/^--http requires --auth-state/);
  });

  it(`H38 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 an auth state directory open to group or others is refused at start`, async () => {
    const dir = mkdtempSync(join(root, "wide-"));
    const cleanVault = join(dir, "vault");
    mkdirSync(cleanVault);
    const authState = join(dir, "auth");
    mkdirSync(authState, { mode: 0o755 });
    chmodSync(authState, 0o755);
    const proc = Object.assign(new EventEmitter(), { exit() {}, umask: () => 0o022, stderr: { write: () => true } });
    await expect(
      startHttpMode(
        { socket: join(dir, "s.sock"), vault: cleanVault, publicUrl: PUBLIC_URL, authState },
        { version: "t", makeRunner: () => async () => ({ stdout: "", stderr: "", exitCode: 0 }), proc },
      ),
    ).rejects.toThrow(/open to group or others/);
    expect(existsSync(join(dir, "s.sock"))).toBe(false);
  });

  it(`H39 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 /mcp without a valid token is 401 with resource_metadata and runs nothing; a token is served; other paths are 404`, async () => {
    const dir = mkdtempSync(join(root, "wire-"));
    const cleanVault = join(dir, "vault");
    mkdirSync(cleanVault);
    const socket = join(dir, "mcp.sock");
    const authState = join(dir, "auth");
    const calls: string[][] = [];
    const proc = Object.assign(new EventEmitter(), { exit() {}, umask: () => 0o022, stderr: { write: () => true } });
    const listening = await startHttpMode(
      { socket, vault: cleanVault, publicUrl: PUBLIC_URL, authState },
      {
        version: "t",
        makeRunner: () => async (args) => {
          calls.push([...args]);
          return { stdout: "{}", stderr: "", exitCode: 0 };
        },
        proc,
      },
    );
    try {
      const call = rpc(1, "tools/call", { name: "search", arguments: { text: "a" } });
      for (const headers of [{}, { Authorization: "Bearer not-a-token" }] as Record<string, string>[]) {
        const refused = await httpAt(socket, "POST", "/mcp", call, headers);
        expect(refused.status).toBe(401);
        expect(String(refused.headers["www-authenticate"])).toContain(`resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource"`);
      }
      expect((await httpAt(socket, "POST", "/mcp", "{not json", { Authorization: "Bearer wrong" })).status).toBe(401);
      expect(calls).toHaveLength(0);
      const served = await httpAt(socket, "POST", "/mcp", call, bearer(authState));
      expect(served.status).toBe(200);
      expect(calls).toHaveLength(1);
      for (const path of ["/", "/mcp/", "/MCP", "/mcpx", "/x/mcp"]) {
        expect((await httpAt(socket, "POST", path, call, bearer(authState))).status).toBe(404);
      }
      expect(calls).toHaveLength(1);
      const metadata = await httpAt(socket, "GET", "/.well-known/oauth-protected-resource");
      expect(JSON.parse(metadata.body).resource).toBe(RESOURCE);
    } finally {
      await new Promise<void>((done) => listening.close(() => done()));
    }
  });

  it(`H40 @req:91151e0c-61ca-4c96-90d5-cdd9c24a40d3 under a public URL with a path the MCP endpoint is the public URL itself: it arrives as /, /mcp is 404`, async () => {
    const pathUrl = `${PUBLIC_URL}/mcp`;
    expect(httpModeSettings({ socket: "/tmp/x.sock", vault, publicUrl: pathUrl, authState: "/tmp/auth" }).publicUrl).toBe(pathUrl);
    const dir = mkdtempSync(join(root, "path-"));
    const cleanVault = join(dir, "vault");
    mkdirSync(cleanVault);
    const socket = join(dir, "mcp.sock");
    const authState = join(dir, "auth");
    const calls: string[][] = [];
    const stderr: string[] = [];
    const proc = Object.assign(new EventEmitter(), { exit() {}, umask: () => 0o022, stderr: { write: (text: string) => stderr.push(text) > 0 } });
    const listening = await startHttpMode(
      { socket, vault: cleanVault, publicUrl: pathUrl, authState },
      {
        version: "t",
        makeRunner: () => async (args) => {
          calls.push([...args]);
          return { stdout: "{}", stderr: "", exitCode: 0 };
        },
        proc,
      },
    );
    try {
      expect(stderr.join("")).toContain(`resource ${pathUrl}`);
      const call = rpc(1, "tools/call", { name: "search", arguments: { text: "a" } });
      const refused = await httpAt(socket, "POST", "/", call, {});
      expect(refused.status).toBe(401);
      expect(String(refused.headers["www-authenticate"])).toContain(`resource_metadata="${pathUrl}/.well-known/oauth-protected-resource"`);
      expect(calls).toHaveLength(0);
      const token = { Authorization: `Bearer ${new AuthStore(authState).issueTokens("test-client", pathUrl).accessToken}` };
      expect((await httpAt(socket, "POST", "/", call, token)).status).toBe(200);
      expect(calls).toHaveLength(1);
      for (const path of ["/mcp", "/mcp/", "/x"]) expect((await httpAt(socket, "POST", path, call, token)).status).toBe(404);
      expect(calls).toHaveLength(1);
      expect(JSON.parse((await httpAt(socket, "GET", "/.well-known/oauth-protected-resource")).body).resource).toBe(pathUrl);
    } finally {
      await new Promise<void>((done) => listening.close(() => done()));
    }
  });
});
