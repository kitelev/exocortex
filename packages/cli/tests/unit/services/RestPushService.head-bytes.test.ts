/**
 * CLI `fetch` transport — `HEAD` and byte responses (req
 * 3649cd23-c286-4588-87d8-9c85c48851fe, RFC abf58840 §Ч1 «Транспорт»).
 *
 * A successful HEAD hands back status + headers and reads no body; a request
 * with `responseType: "bytes"` hands back the raw body, byte for byte, with no
 * JSON parse and no text decode. A non-2xx answer to either throws exactly like
 * any other request — same message shape, same rate-limit fields. A request
 * that sets neither keeps the historic JSON path (control).
 */

import { describe, expect, it, jest } from "@jest/globals";
import { RestPushService } from "../../../src/services/RestPushService";

const FAKE_PAT = "ghp_" + "B".repeat(36);
const URL_ = "https://api.example.test/repos/o/r/thing";
/** Not valid UTF-8 on purpose: a lone continuation byte, a NUL, 0xFF. */
const RAW = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x41, 0xc3]);

interface Probe {
  response: Response;
  textCalls: () => number;
  bytesCalls: () => number;
}

/** A Response-like object that counts every body read. */
function probe(status: number, body: Uint8Array, headers: Record<string, string> = {}): Probe {
  let text = 0;
  let bytes = 0;
  const response = {
    status,
    ok: status >= 200 && status < 300,
    statusText: "",
    headers: new Headers(headers),
    text: async () => {
      text++;
      return new TextDecoder().decode(body);
    },
    arrayBuffer: async () => {
      bytes++;
      return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
    },
  } as unknown as Response;
  return { response, textCalls: () => text, bytesCalls: () => bytes };
}

function transportOver(p: Probe) {
  const fetchImpl = jest.fn(async (_url: string, _init?: RequestInit) => p.response);
  const transport = new RestPushService({
    token: FAKE_PAT,
    fetchImpl: fetchImpl as unknown as typeof fetch,
  }).transport();
  return { transport, fetchImpl };
}

describe("RestPushService transport — HEAD and byte responses", () => {
  it("T1 @req:3649cd23-c286-4588-87d8-9c85c48851fe a successful HEAD returns status and a case-insensitive header getter, and reads no body", async () => {
    const p = probe(200, new TextEncoder().encode('{"not":"read"}'), {
      "X-Gitlab-Blob-Id": "abc123",
    });
    const { transport, fetchImpl } = transportOver(p);
    const resp = await transport({ method: "HEAD", url: URL_ });
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: "HEAD" });
    expect(Object.keys(resp).sort()).toEqual(["headers", "status"]);
    expect(resp.status).toBe(200);
    expect(resp.headers?.("x-gitlab-blob-id")).toBe("abc123");
    expect(p.textCalls()).toBe(0);
    expect(p.bytesCalls()).toBe(0);
  });

  it("T2 @req:3649cd23-c286-4588-87d8-9c85c48851fe a byte response returns the raw body byte for byte, with no JSON and no text", async () => {
    const p = probe(200, RAW);
    const { transport } = transportOver(p);
    const resp = await transport({ method: "GET", url: URL_, responseType: "bytes" });
    expect(resp.bytes).toBeInstanceOf(Uint8Array);
    expect([...(resp.bytes ?? [])]).toEqual([...RAW]);
    expect(resp.json).toBeUndefined();
    expect(resp.text).toBeUndefined();
    expect(p.textCalls()).toBe(0);
    expect(p.bytesCalls()).toBe(1);
  });

  it("T3 @req:3649cd23-c286-4588-87d8-9c85c48851fe a non-2xx HEAD throws the shared error shape with rate-limit fields", async () => {
    const p = probe(429, new Uint8Array(), { "Retry-After": "7" });
    const { transport } = transportOver(p);
    const err = await transport({ method: "HEAD", url: URL_ }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(`GitHub request HEAD ${URL_} → HTTP 429: `);
    expect((err as { retryAfterMs?: number }).retryAfterMs).toBe(7000);
  });

  it("T4 @req:3649cd23-c286-4588-87d8-9c85c48851fe a non-2xx byte request throws the shared error shape with the body text", async () => {
    const p = probe(404, new TextEncoder().encode('{"message":"Not Found"}'));
    const { transport } = transportOver(p);
    const err = await transport({ method: "GET", url: URL_, responseType: "bytes" }).catch(
      (e: unknown) => e,
    );
    expect((err as Error).message).toBe(
      `GitHub request GET ${URL_} → HTTP 404: {"message":"Not Found"}`,
    );
    expect(p.bytesCalls()).toBe(0);
  });

  it("T5 @req:3649cd23-c286-4588-87d8-9c85c48851fe control: a request without the new mode keeps the JSON path", async () => {
    const p = probe(200, new TextEncoder().encode('{"sha":"abc"}'));
    const { transport } = transportOver(p);
    const resp = await transport({ method: "GET", url: URL_ });
    expect(resp.json).toEqual({ sha: "abc" });
    expect(resp.text).toBe('{"sha":"abc"}');
    expect(resp.bytes).toBeUndefined();
    expect(p.bytesCalls()).toBe(0);
  });

  it("T7 @req:3649cd23-c286-4588-87d8-9c85c48851fe a HEAD that also asks for bytes reads no body — HEAD wins", async () => {
    const p = probe(200, RAW);
    const { transport } = transportOver(p);
    const resp = await transport({ method: "HEAD", url: URL_, responseType: "bytes" });
    expect(Object.keys(resp).sort()).toEqual(["headers", "status"]);
    expect(p.textCalls()).toBe(0);
    expect(p.bytesCalls()).toBe(0);
  });

  it("T8 @req:3649cd23-c286-4588-87d8-9c85c48851fe a byte body that fails mid-read throws the transport-failure shape, redacted", async () => {
    const response = {
      status: 200,
      ok: true,
      statusText: "",
      headers: new Headers(),
      text: async () => "",
      arrayBuffer: async () => {
        throw new Error(`socket reset while sending ${FAKE_PAT}`);
      },
    } as unknown as Response;
    const transport = new RestPushService({
      token: FAKE_PAT,
      fetchImpl: (async () => response) as unknown as typeof fetch,
    }).transport();
    const err = await transport({ method: "GET", url: URL_, responseType: "bytes" }).catch(
      (e: unknown) => e,
    );
    expect((err as Error).message).toBe(
      "GitHub request failed: socket reset while sending ***REDACTED***",
    );
  });

  it("T6 @req:3649cd23-c286-4588-87d8-9c85c48851fe a HEAD with an explicit json mode still reads no body", async () => {
    const p = probe(200, new TextEncoder().encode("{}"));
    const { transport } = transportOver(p);
    const resp = await transport({ method: "HEAD", url: URL_, responseType: "json" });
    expect(Object.keys(resp).sort()).toEqual(["headers", "status"]);
    expect(p.textCalls()).toBe(0);
  });
});
