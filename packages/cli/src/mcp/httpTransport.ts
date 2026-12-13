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
}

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

/** Read the body; `null` when it is larger than `limit` (the caller answers 413). */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolvePromise(over ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Build the request handler of the HTTP transport around a read-only {@link McpServer}. */
export function createMcpHttpHandler(
  server: McpServer,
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
    try {
      const response = await server.handle(decoded);
      if (response === null) {
        sendEmpty(res, 202);
      } else {
        sendJson(res, 200, response);
      }
    } catch (error) {
      sendJson(
        res,
        500,
        errorBody(JSON_RPC_INTERNAL_ERROR, `Internal error: ${error instanceof Error ? error.message : String(error)}`, requestId),
      );
    } finally {
      if (isToolCall) callsInFlight--;
    }
  };
}

/**
 * Make `socketPath` free for a new socket: a stale socket file is removed; any
 * other kind of file is refused (it is not ours to delete).
 */
export function clearStaleSocket(socketPath: string): void {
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
  clearStaleSocket(socketPath);
  const server = createServer((req, res) => {
    void handler(req, res);
  });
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
