/**
 * The two transport caches pass `HEAD` and byte responses through untouched
 * (req 3649cd23-c286-4588-87d8-9c85c48851fe, RFC abf58840 §Ч1 «Транспорт»).
 *
 * Both caches store the JSON shape of a response (the conditional store keeps
 * the text body behind an ETag; the object cache keeps the base64 envelope of
 * an immutable object). A byte response stored there, or replayed from there,
 * would be the wrong payload — so a byte request reaches the transport with no
 * conditional header, is never answered from a cache and never written into
 * one. A HEAD is out of both by its method. A JSON GET at the same URL keeps
 * its caching (control).
 */

import { createHash } from "node:crypto";

import {
  ConditionalRequestCache,
  ImmutableObjectCache,
  conditionalCacheKey,
  withConditionalRequests,
  withImmutableObjectCache,
  type ConditionalStoreIO,
  type ObjectCacheEntry,
  type ObjectCacheIO,
  type RestCommitRequest,
  type RestCommitResponse,
  type Sha1Fn,
} from "../../../../src";

const API = "https://api.github.com";
const REF_URL = `${API}/repos/o/r/git/refs/heads/main`;
const BLOB_CONTENT = "hello\n";
const BLOB = createHash("sha1")
  .update(Buffer.concat([Buffer.from(`blob ${BLOB_CONTENT.length}\0`), Buffer.from(BLOB_CONTENT)]))
  .digest("hex");
const BLOB_URL = `${API}/repos/o/r/git/blobs/${BLOB}`;
const RAW = new Uint8Array([0xff, 0x00, 0x80]);

const sha1: Sha1Fn = async (bytes) =>
  createHash("sha1").update(Buffer.from(bytes)).digest("hex");

function memoryStore(): ConditionalStoreIO & { writes: () => number } {
  let content: string | null = null;
  let writes = 0;
  return {
    async read() {
      return content;
    },
    async writeAtomic(next) {
      writes++;
      content = next;
    },
    writes: () => writes,
  };
}

function memoryIO(): ObjectCacheIO & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async read(key) {
      return map.get(key) ?? null;
    },
    async write(key, content) {
      map.set(key, content);
    },
    async remove(key) {
      map.delete(key);
    },
    async list(): Promise<ObjectCacheEntry[]> {
      return [...map.entries()].map(([key, v]) => ({ key, size: v.length, lastUsedMs: 1 }));
    },
    async markUsed() {},
  };
}

/** Remote that answers every read; ETag on refs, 304 on a matching validator. */
function remote(): ((req: RestCommitRequest) => Promise<RestCommitResponse>) & {
  seen: RestCommitRequest[];
} {
  const seen: RestCommitRequest[] = [];
  const fn = async (req: RestCommitRequest): Promise<RestCommitResponse> => {
    seen.push(req);
    const headers = (name: string): string | undefined =>
      name.toLowerCase() === "etag" ? '"v1"' : undefined;
    if (req.method === "HEAD") return { status: 200, headers };
    if (req.responseType === "bytes") return { status: 200, bytes: RAW, headers };
    if (req.headers?.["If-None-Match"] === '"v1"' && req.acceptNotModified === true) {
      return { status: 304, headers };
    }
    if (req.url.includes("/git/blobs/")) {
      return {
        status: 200,
        json: {
          sha: BLOB,
          content: Buffer.from(BLOB_CONTENT).toString("base64"),
          encoding: "base64",
        },
      };
    }
    return { status: 200, json: { object: { sha: "a".repeat(40) } }, text: "x", headers };
  };
  return Object.assign(fn, { seen });
}

describe("transport caches — HEAD and byte responses pass through", () => {
  it("K1 @req:3649cd23-c286-4588-87d8-9c85c48851fe a byte or HEAD request has no conditional key; a JSON GET at the same URL keeps one", () => {
    expect(conditionalCacheKey({ method: "GET", url: REF_URL, responseType: "bytes" })).toBeNull();
    expect(conditionalCacheKey({ method: "HEAD", url: REF_URL })).toBeNull();
    expect(conditionalCacheKey({ method: "GET", url: REF_URL })).toBe(REF_URL);
    expect(conditionalCacheKey({ method: "GET", url: REF_URL, responseType: "json" })).toBe(REF_URL);
  });

  it("K2 @req:3649cd23-c286-4588-87d8-9c85c48851fe with a stored validator, a byte request goes out without If-None-Match, gets its bytes, and stores nothing", async () => {
    const inner = remote();
    const store = memoryStore();
    const transport = withConditionalRequests(inner, new ConditionalRequestCache({ io: store }));
    await transport({ method: "GET", url: REF_URL }); // stores the validator
    const writesBefore = store.writes();

    const resp = await transport({ method: "GET", url: REF_URL, responseType: "bytes" });

    const last = inner.seen[inner.seen.length - 1];
    expect(last.headers?.["If-None-Match"]).toBeUndefined();
    expect(last.acceptNotModified).toBeUndefined();
    expect([...(resp.bytes ?? [])]).toEqual([...RAW]);
    expect(store.writes()).toBe(writesBefore);
    // Control: a JSON read of the same URL IS conditional.
    await transport({ method: "GET", url: REF_URL });
    expect(inner.seen[inner.seen.length - 1].headers?.["If-None-Match"]).toBe('"v1"');
  });

  it("K3 @req:3649cd23-c286-4588-87d8-9c85c48851fe a byte read of an immutable object is never served from, nor written into, the object cache", async () => {
    const inner = remote();
    const io = memoryIO();
    const transport = withImmutableObjectCache(
      inner,
      new ImmutableObjectCache({ io, sha1, sweepIntervalBytes: 0 }),
    );

    const a = await transport({ method: "GET", url: BLOB_URL, responseType: "bytes" });
    const b = await transport({ method: "GET", url: BLOB_URL, responseType: "bytes" });
    expect([...(a.bytes ?? [])]).toEqual([...RAW]);
    expect([...(b.bytes ?? [])]).toEqual([...RAW]);
    expect(inner.seen).toHaveLength(2);
    expect(io.map.size).toBe(0);

    // Control: a JSON read is stored, and its repeat is served from the cache.
    await transport({ method: "GET", url: BLOB_URL });
    await transport({ method: "GET", url: BLOB_URL });
    expect(inner.seen).toHaveLength(3);
    expect(io.map.size).toBe(1);
  });

  it("K4 @req:3649cd23-c286-4588-87d8-9c85c48851fe a byte read after a JSON read of the same object still reaches the transport", async () => {
    const inner = remote();
    const io = memoryIO();
    const transport = withImmutableObjectCache(
      inner,
      new ImmutableObjectCache({ io, sha1, sweepIntervalBytes: 0 }),
    );
    await transport({ method: "GET", url: BLOB_URL }); // cached as JSON
    const resp = await transport({ method: "GET", url: BLOB_URL, responseType: "bytes" });
    expect([...(resp.bytes ?? [])]).toEqual([...RAW]);
    expect(resp.json).toBeUndefined();
    expect(inner.seen).toHaveLength(2);
  });
});
