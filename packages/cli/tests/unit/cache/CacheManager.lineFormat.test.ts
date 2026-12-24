/**
 * ems__Bug 2f55af81 — the triple cache is written and read one record per
 * line, so a cache larger than V8's maximum string length still persists.
 *
 * V8 throws `RangeError: Invalid string length` from `JSON.stringify` /
 * `Buffer#toString` once a string would exceed 2^29 − 24 characters. A real
 * vault needs ~76 k files to get there; here the limit is SIMULATED on a
 * small vault: `JSON.stringify` / `JSON.parse` throw exactly that error when
 * handed the whole cache document (or a string longer than half of it). The
 * pre-fix writer (`fs.writeJson`) and reader (`fs.readJson`) both handle the
 * document as one string, so they fail these axes; a per-record writer and
 * reader never build such a string and pass.
 *
 * Requirement: @req:42812747-8b76-4525-aaaa-00857ea98599
 */
import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from "@jest/globals";
import fs from "fs-extra";
import path from "path";
import os from "os";
import { Triple, IRI, Literal } from "@kitelev/exocortex-core";
import {
  CacheManager,
  CACHE_FORMAT_VERSION,
  cacheFileIO,
} from "../../../src/cache/CacheManager.js";

const REQ = "@req:42812747-8b76-4525-aaaa-00857ea98599";
const FILES = 30;

const realStringify = JSON.stringify;
const realParse = JSON.parse;

describe(`CacheManager line format (ems__Bug 2f55af81) ${REQ}`, () => {
  let tempDir: string;
  let vaultPath: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "cache-lines-2f55af81-"));
    vaultPath = path.join(tempDir, "vault");
    for (let i = 0; i < FILES; i++) {
      const uid = `0000000${i}`.slice(-8) + "-0000-4000-8000-000000000000";
      await fs.outputFile(
        path.join(vaultPath, "notes", `${uid}.md`),
        `---\nexo__Asset_uid: ${uid}\nexo__Instance_class: "[[ems__Task]]"\nexo__Asset_label: "Note ${i} — line\\nbreak \u2028 sep"\n---\nBody ${i}\n`,
        "utf-8",
      );
    }
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.remove(tempDir);
  });

  /** `JSON.stringify` refuses the whole cache document, as V8 does past its string limit. */
  function refuseWholeDocumentStringify(): void {
    jest.spyOn(JSON, "stringify").mockImplementation(((
      value: unknown,
      ...rest: unknown[]
    ) => {
      if (
        value !== null &&
        typeof value === "object" &&
        "metadata" in value &&
        "files" in value
      ) {
        throw new RangeError("Invalid string length");
      }
      return (realStringify as (...a: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify);
  }

  /** `JSON.parse` refuses any text longer than `limit`, as V8 does past its string limit. */
  function refuseParseLongerThan(limit: number): void {
    jest.spyOn(JSON, "parse").mockImplementation(((
      text: string,
      ...rest: unknown[]
    ) => {
      if (typeof text === "string" && text.length > limit) {
        throw new RangeError("Invalid string length");
      }
      return (realParse as (...a: unknown[]) => unknown)(text, ...rest);
    }) as typeof JSON.parse);
  }

  it(`L1 the cache persists although the whole document cannot be one string ${REQ}`, async () => {
    refuseWholeDocumentStringify();
    const cache = new CacheManager(vaultPath);
    const built = await cache.loadOrBuild();
    expect(built.mode).toBe("rebuild");
    expect(await fs.pathExists(cache.getCachePath())).toBe(true);
    jest.restoreAllMocks();
    const next = await new CacheManager(vaultPath).loadOrBuild();
    expect(next.mode).toBe("hit");
    expect(next.triples.length).toBe(built.triples.length);
  });

  it(`L2 a cache larger than one parsable string is still read as a hit ${REQ}`, async () => {
    await new CacheManager(vaultPath).loadOrBuild();
    const size = (await fs.stat(new CacheManager(vaultPath).getCachePath()))
      .size;
    refuseParseLongerThan(Math.floor(size / 2));
    const next = await new CacheManager(vaultPath).loadOrBuild();
    expect(next.mode).toBe("hit");
  });

  it(`L3 the file is the same JSON value, metadata first within 4 KB, one record per line ${REQ}`, async () => {
    const cache = new CacheManager(vaultPath);
    const built = await cache.loadOrBuild();
    await cache.saveInferredTriples([
      new Triple(
        new IRI("obsidian://vault/notes/x.md"),
        new IRI("https://exocortex.my/ontology/exo#Asset_label"),
        new Literal("inferred"),
      ),
    ]);
    const text = await fs.readFile(cache.getCachePath(), "utf-8");
    const lines = text.split("\n");
    // header + FILES entries + inferred marker + 1 triple + end + trailing ""
    expect(lines.length).toBe(1 + FILES + 1 + 1 + 1 + 1);
    const head = text.slice(0, 4096);
    expect(head).toContain(`"formatVersion":${CACHE_FORMAT_VERSION}`);
    expect(head).toContain('"inferenceEnabled":true');
    const asJson = realParse(text) as {
      metadata: { fileCount: number };
      files: unknown[];
      inferred: unknown[];
    };
    expect(asJson.files).toHaveLength(FILES);
    expect(asJson.metadata.fileCount).toBe(FILES);
    expect(asJson.inferred).toHaveLength(1);
    expect(await cacheFileIO.read(cache.getCachePath())).toEqual(asJson);
    expect(built.triples.length).toBeGreaterThan(0);
  });

  it(`L4 a cache written by an earlier CLI (one line) is still read as a hit ${REQ}`, async () => {
    const cache = new CacheManager(vaultPath);
    await cache.loadOrBuild();
    const value = realParse(await fs.readFile(cache.getCachePath(), "utf-8"));
    await fs.writeFile(cache.getCachePath(), realStringify(value), "utf-8");
    expect((await new CacheManager(vaultPath).loadOrBuild()).mode).toBe("hit");
  });

  it(`L5 a truncated or padded line-format file is not trusted — the cache is rebuilt ${REQ}`, async () => {
    const cache = new CacheManager(vaultPath);
    await cache.loadOrBuild();
    const text = await fs.readFile(cache.getCachePath(), "utf-8");
    const cut = text.split("\n").slice(0, 10).join("\n") + "\n";
    await fs.writeFile(cache.getCachePath(), cut, "utf-8");
    expect((await new CacheManager(vaultPath).loadOrBuild()).mode).toBe(
      "rebuild",
    );
    const whole = await fs.readFile(cache.getCachePath(), "utf-8");
    await fs.writeFile(cache.getCachePath(), whole + "garbage\n", "utf-8");
    expect((await new CacheManager(vaultPath).loadOrBuild()).mode).toBe(
      "rebuild",
    );
  });

  it(`L6 an empty vault round-trips: no files, no inferred triples ${REQ}`, async () => {
    const empty = path.join(tempDir, "empty");
    await fs.ensureDir(empty);
    const cache = new CacheManager(empty);
    await cache.loadOrBuild();
    const value = await cacheFileIO.read(cache.getCachePath());
    expect(value).toMatchObject({ files: [], inferred: [] });
    expect((await new CacheManager(empty).loadOrBuild()).mode).toBe("hit");
  });

  it(`L7 a cache written across many buffer flushes round-trips record for record ${REQ}`, async () => {
    const cache = new CacheManager(vaultPath);
    const whole = await cache.loadOrBuild();
    const oneFlush = await fs.readFile(cache.getCachePath(), "utf-8");
    const saved = cacheFileIO.chunkChars;
    cacheFileIO.chunkChars = 512; // every few records — the 564 MB cache flushes ~140 times
    try {
      await cache.invalidate();
      await new CacheManager(vaultPath).loadOrBuild();
    } finally {
      cacheFileIO.chunkChars = saved;
    }
    const manyFlushes = await fs.readFile(cache.getCachePath(), "utf-8");
    expect(manyFlushes.length).toBeGreaterThan(512 * 4);
    expect(realParse(manyFlushes)).toEqual({
      ...(realParse(oneFlush) as object),
      metadata: expect.anything(),
    });
    const next = await new CacheManager(vaultPath).loadOrBuild();
    expect(next.mode).toBe("hit");
    expect(next.triples.length).toBe(whole.triples.length);
  });

  it(`L8 a missing separator comma or a comma after the last record is refused, as JSON would ${REQ}`, async () => {
    const cache = new CacheManager(vaultPath);
    await cache.loadOrBuild();
    const lines = (await fs.readFile(cache.getCachePath(), "utf-8")).split(
      "\n",
    );
    const noComma = [...lines];
    noComma[3] = noComma[3].replace(/,$/, "");
    await fs.writeFile(cache.getCachePath(), noComma.join("\n"), "utf-8");
    await expect(cacheFileIO.read(cache.getCachePath())).rejects.toThrow();
    const trailing = [...lines];
    trailing[FILES] = trailing[FILES] + ",";
    await fs.writeFile(cache.getCachePath(), trailing.join("\n"), "utf-8");
    await expect(cacheFileIO.read(cache.getCachePath())).rejects.toThrow();
    expect((await new CacheManager(vaultPath).loadOrBuild()).mode).toBe(
      "rebuild",
    );
  });
});
