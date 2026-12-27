/**
 * Streamable HTTP transport of `exocortex mcp --http` (req 91151e0c).
 *
 * One JSON-RPC message per POST, answered with one JSON document. No SSE
 * stream is offered: GET (and every other method) is 405, which the protocol
 * allows for a server that does not push messages. Notifications and
 * client responses are acknowledged with 202 and no body. JSON-RPC batches
 * are not part of revision 2025-06-18 and are refused.
 *
 * At most `maxConcurrentCalls` `tools/call` requests run at once; one more is
 * answered 429 before anything runs, so CLI processes cannot pile up.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { lstatSync, unlinkSync } from "fs";
import { connect } from "net";
import {
  JSON_RPC_INTERNAL_ERROR,
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_PARSE_ERROR,
  type JsonRpcMessage,
  type JsonRpcResponse,
  type McpServer,
} from "./McpServer.js";
import { READ_ONLY_PROTOCOL_VERSION } from "./readTools.js";

/** Default limit of a request body. A tool call is a few kilobytes. */
export const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
/** Default number of `tools/call` requests that may run at once. */
export const DEFAULT_MAX_CONCURRENT_CALLS = 2;
/** Revisions accepted in the `MCP-Protocol-Version` header. */
export const SUPPORTED_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([READ_ONLY_PROTOCOL_VERSION, "2025-03-26"]);
/** JSON-RPC error code of the «too many concurrent calls» answer (server-defined range). */
export const JSON_RPC_BUSY = -32000;

export interface McpHttpOptions {
  maxBodyBytes?: number;
  maxConcurrentCalls?: number;
  /** Trusted opt-in realm guard; rechecked before releasing any computed response. */
  beforeResponse?: () => boolean | Promise<boolean>;
}

/** Time allowed to receive a whole request (headers and body); the answer itself may take longer. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Time allowed to receive the request headers. */
export const HEADERS_TIMEOUT_MS = 10_000;
/** Connections kept at once; more are refused by the server. */
export const MAX_CONNECTIONS = 16;

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(text)),
    ...headers,
  });
  res.end(text);
}

function sendEmpty(res: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Length": "0", ...headers });
  res.end();
}

function errorBody(code: number, message: string, id: JsonRpcResponse["id"] = null): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/**
 * Read the body; `null` as soon as it grows past `limit` (the caller answers 413
 * and drops the connection — the rest of the body is never read).
 */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limit) {
        settled = true;
        req.off("data", onData);
        req.pause();
        resolvePromise(null);
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => {
      if (!settled) resolvePromise(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}

/** Build the request handler of the HTTP transport around a read-only {@link McpServer}. */
export function createMcpHttpHandler(
  server: Pick<McpServer, "handle">,
  options: McpHttpOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxConcurrentCalls = options.maxConcurrentCalls ?? DEFAULT_MAX_CONCURRENT_CALLS;
  let callsInFlight = 0;

  return async (req, res) => {
    if (req.method !== "POST") {
      req.resume();
      sendEmpty(res, 405, { Allow: "POST" });
      return;
    }

    const header = req.headers["mcp-protocol-version"];
    if (header !== undefined && (Array.isArray(header) || !SUPPORTED_PROTOCOL_VERSIONS.has(header))) {
      req.resume();
      sendJson(res, 400, errorBody(JSON_RPC_INVALID_REQUEST, `Unsupported MCP-Protocol-Version: ${String(header)}`));
      return;
    }

    let body: Buffer | null;
    try {
      body = await readBody(req, maxBodyBytes);
    } catch {
      sendJson(res, 400, errorBody(JSON_RPC_PARSE_ERROR, "Parse error: the request body could not be read"));
      return;
    }
    if (body === null) {
      res.once("finish", () => req.destroy());
      sendJson(res, 413, errorBody(JSON_RPC_INVALID_REQUEST, `Request body larger than ${maxBodyBytes} bytes`), { Connection: "close" });
      return;
    }

    let message: unknown;
    try {
      message = JSON.parse(body.toString("utf8"));
    } catch {
      sendJson(res, 400, errorBody(JSON_RPC_PARSE_ERROR, "Parse error: invalid JSON"));
      return;
    }

    if (Array.isArray(message)) {
      sendJson(res, 400, errorBody(JSON_RPC_INVALID_REQUEST, "Invalid request: JSON-RPC batches are not supported"));
      return;
    }

    if (message !== null && typeof message === "object") {
      const decoded = message as JsonRpcMessage & { result?: unknown; error?: unknown };
      // A notification needs no special case: the server answers it with null → 202 below.
      const isClientResponse = decoded.method === undefined && ("result" in decoded || "error" in decoded);
      if (isClientResponse) {
        sendEmpty(res, 202);
        return;
      }
      if (typeof decoded.method !== "string") {
        sendJson(res, 400, errorBody(JSON_RPC_INVALID_REQUEST, "Invalid request: missing method"));
        return;
      }
      if (decoded.id !== undefined && decoded.id !== null && typeof decoded.id !== "string" && typeof decoded.id !== "number") {
        sendJson(res, 400, errorBody(JSON_RPC_INVALID_REQUEST, "Invalid request: id must be a string, a number or null"));
        return;
      }
    }

    const decoded = message as JsonRpcMessage;
    const isToolCall = decoded !== null && typeof decoded === "object" && decoded.method === "tools/call";
    const requestId =
      decoded !== null && typeof decoded === "object" && (typeof decoded.id === "string" || typeof decoded.id === "number")
        ? decoded.id
        : null;

    if (isToolCall) {
      if (callsInFlight >= maxConcurrentCalls) {
        sendJson(res, 429, errorBody(JSON_RPC_BUSY, `Too many concurrent tool calls (limit ${maxConcurrentCalls}); retry later`, requestId), {
          "Retry-After": "5",
        });
        return;
      }
      callsInFlight++;
    }
    // The client going away before the answer cancels the call: its CLI run is
    // killed and its slot frees at once, instead of at the timeout.
    const cancel = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) cancel.abort();
    });
    try {
      const response = await server.handle(decoded, { signal: cancel.signal });
      if (options.beforeResponse !== undefined && !(await options.beforeResponse())) {
        sendJson(res, 403, { error: "authorized_read_unavailable" });
        return;
      }
      if (response === null) {
        sendEmpty(res, 202);
      } else {
        sendJson(res, 200, response);
      }
    } catch (error) {
      sendJson(
        res,
        500,
        errorBody(JSON_RPC_INTERNAL_ERROR,
          options.beforeResponse
            ? "authorized read unavailable"
            : `Internal error: ${error instanceof Error ? error.message : String(error)}`,
          requestId,
        ),
      );
    } finally {
      if (isToolCall) callsInFlight--;
    }
  };
}

/** Whether a server answers on the unix socket at `socketPath`. */
function socketIsLive(socketPath: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const probe = connect(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolvePromise(true);
    });
    probe.once("error", () => resolvePromise(false));
  });
}

/**
 * Make `socketPath` free for a new socket: a stale socket file is removed; a
 * socket another server still listens on, and any other kind of file, are
 * refused (they are not ours to delete).
 */
export async function clearStaleSocket(socketPath: string): Promise<void> {
  let stats;
  try {
    stats = lstatSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stats.isSocket()) {
    throw new Error(`Refusing to start: ${socketPath} exists and is not a socket`);
  }
  if (await socketIsLive(socketPath)) {
    throw new Error(`Refusing to start: another server is listening on ${socketPath}`);
  }
  unlinkSync(socketPath);
}

/**
 * Listen on a unix socket readable and writable by the owner only. The umask is
 * narrowed for the bind so the socket is never created with wider rights.
 */
export async function listenOnSocket(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  socketPath: string,
): Promise<Server> {
  await clearStaleSocket(socketPath);
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  // `Expect: 100-continue` is answered by the handler, not by Node before it: an
  // unauthorised request must not be invited to send its body (req 4153eb29).
  server.on("checkContinue", (req, res) => {
    void handler(req, res);
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.maxConnections = MAX_CONNECTIONS;
  return new Promise((resolvePromise, reject) => {
    const previousUmask = process.umask(0o177);
    server.once("error", (error) => {
      process.umask(previousUmask);
      reject(error);
    });
    server.listen(socketPath, () => {
      process.umask(previousUmask);
      resolvePromise(server);
    });
  });
}
