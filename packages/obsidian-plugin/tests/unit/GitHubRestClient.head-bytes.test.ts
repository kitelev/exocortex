/**
 * Plugin `requestUrl` transport — `HEAD` and byte responses (req
 * 3649cd23-c286-4588-87d8-9c85c48851fe, RFC abf58840 §Ч1 «Транспорт»).
 *
 * Obsidian's `RequestUrlResponse.json` and `.text` are lazy getters that
 * decode / parse the body on access — so "reads no body" is observable: the
 * getters below count their own reads and the parse throws, as it would on a
 * non-JSON payload. A byte response comes from `arrayBuffer`, byte for byte.
 * `responseType` is this contract's field, not a `requestUrl` option: it must
 * not reach the platform call.
 */

import type { App } from "obsidian";
// jsdom lacks TextEncoder/TextDecoder — the counted getters below need them.
import { TextDecoder, TextEncoder } from "node:util";
if (typeof globalThis.TextEncoder === "undefined") {
  globalThis.TextEncoder = TextEncoder as typeof globalThis.TextEncoder;
}
if (typeof globalThis.TextDecoder === "undefined") {
  globalThis.TextDecoder = TextDecoder as unknown as typeof globalThis.TextDecoder;
}

jest.mock("obsidian", () => ({
  requestUrl: jest.fn(),
}));

// Import after jest.mock declarations so the mocked module resolves.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { GitHubRestClient } = require("../../src/infrastructure/adapters/GitHubRestClient");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const requestUrlMock: jest.Mock = require("obsidian").requestUrl;

const FAKE_PAT = "ghp_" + "D".repeat(36);
const fakeApp = {} as App;
const URL_ = "https://api.example.test/repos/o/r/thing";
/** Not valid UTF-8 on purpose. */
const RAW = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x41, 0xc3]);

interface Counted {
  response: Record<string, unknown>;
  jsonReads: () => number;
  textReads: () => number;
}

/** A RequestUrlResponse whose `json` / `text` getters count every access. */
function counted(status: number, body: Uint8Array, headers: Record<string, string> = {}): Counted {
  let json = 0;
  let text = 0;
  const response: Record<string, unknown> = {
    status,
    headers,
    arrayBuffer: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
  };
  Object.defineProperty(response, "json", {
    enumerable: true,
    get() {
      json++;
      return JSON.parse(new TextDecoder().decode(body));
    },
  });
  Object.defineProperty(response, "text", {
    enumerable: true,
    get() {
      text++;
      return new TextDecoder().decode(body);
    },
  });
  return { response, jsonReads: () => json, textReads: () => text };
}

function transport() {
  return new GitHubRestClient({ pat: FAKE_PAT, app: fakeApp }).restTransport();
}

describe("GitHubRestClient transport — HEAD and byte responses", () => {
  beforeEach(() => {
    requestUrlMock.mockReset();
  });

  it("U1 @req:3649cd23-c286-4588-87d8-9c85c48851fe a successful HEAD returns status and a case-insensitive header getter, and reads no body", async () => {
    const c = counted(200, RAW, { "x-gitlab-blob-id": "abc123" });
    requestUrlMock.mockResolvedValue(c.response);
    const resp = await transport()({ method: "HEAD", url: URL_ });
    expect(requestUrlMock.mock.calls[0][0]).toMatchObject({ method: "HEAD", url: URL_ });
    expect(Object.keys(resp).sort()).toEqual(["headers", "status"]);
    expect(resp.headers("X-Gitlab-Blob-Id")).toBe("abc123");
    expect(c.jsonReads()).toBe(0);
    expect(c.textReads()).toBe(0);
  });

  it("U2 @req:3649cd23-c286-4588-87d8-9c85c48851fe a byte response returns the raw body byte for byte, with no JSON and no text", async () => {
    const c = counted(200, RAW);
    requestUrlMock.mockResolvedValue(c.response);
    const resp = await transport()({ method: "GET", url: URL_, responseType: "bytes" });
    expect(resp.bytes).toBeInstanceOf(Uint8Array);
    expect([...resp.bytes]).toEqual([...RAW]);
    expect(resp.json).toBeUndefined();
    expect(resp.text).toBeUndefined();
    expect(c.jsonReads()).toBe(0);
    expect(c.textReads()).toBe(0);
  });

  it("U3 @req:3649cd23-c286-4588-87d8-9c85c48851fe `responseType` never reaches requestUrl; the platform call keeps its prior shape", async () => {
    // A JSON-valid body on purpose: this axis measures only the shape of the
    // platform call, so it must not depend on which branch reads the body.
    requestUrlMock.mockResolvedValue(counted(200, new TextEncoder().encode("{}")).response);
    await transport()({ method: "GET", url: URL_, responseType: "bytes" });
    const param = requestUrlMock.mock.calls[0][0] as Record<string, unknown>;
    expect("responseType" in param).toBe(false);
    expect(Object.keys(param).sort()).toEqual(["headers", "method", "throw", "url"]);
  });

  it("U4 @req:3649cd23-c286-4588-87d8-9c85c48851fe a non-2xx HEAD or byte request throws the shared error shape with rate-limit fields", async () => {
    requestUrlMock.mockResolvedValue(counted(429, new Uint8Array(), { "retry-after": "5" }).response);
    const head = await transport()({ method: "HEAD", url: URL_ }).catch((e: unknown) => e);
    expect((head as Error).message).toBe(`GitHub request HEAD ${URL_} → HTTP 429: `);
    expect((head as { retryAfterMs?: number }).retryAfterMs).toBe(5000);

    requestUrlMock.mockResolvedValue(
      counted(404, new TextEncoder().encode('{"message":"Not Found"}')).response,
    );
    const bytes = await transport()({ method: "GET", url: URL_, responseType: "bytes" }).catch(
      (e: unknown) => e,
    );
    expect((bytes as Error).message).toBe(
      `GitHub request GET ${URL_} → HTTP 404: {"message":"Not Found"}`,
    );
  });

  it("U6 @req:3649cd23-c286-4588-87d8-9c85c48851fe a HEAD that also asks for bytes reads no body — HEAD wins", async () => {
    requestUrlMock.mockResolvedValue(counted(200, RAW).response);
    const resp = await transport()({ method: "HEAD", url: URL_, responseType: "bytes" });
    expect(Object.keys(resp).sort()).toEqual(["headers", "status"]);
  });

  it("U5 @req:3649cd23-c286-4588-87d8-9c85c48851fe control: a request without the new mode keeps the JSON path", async () => {
    const c = counted(200, new TextEncoder().encode('{"sha":"abc"}'));
    requestUrlMock.mockResolvedValue(c.response);
    const resp = await transport()({ method: "GET", url: URL_ });
    expect(resp.json).toEqual({ sha: "abc" });
    expect(resp.text).toBe('{"sha":"abc"}');
    expect(resp.bytes).toBeUndefined();
  });
});
