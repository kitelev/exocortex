/**
 * Golden recording of the ExoSync GitHub request sequence (req f54823ff,
 * RFC abf58840 AC2).
 *
 * The remote-repository port (RFC abf58840 §Ч1) moves every GitHub call of the
 * sync engine behind an interface, one consumer per PR. Each step must leave
 * the wire byte-identical: the same requests, in the same order, with the same
 * URLs, headers and bodies, and the same watermarks. This helper is the
 * measuring instrument for that promise — shared by the three layers that put
 * bytes on the wire (core transport, CLI `fetch`, plugin `requestUrl`).
 *
 * ⛔ The fixture lives under `tests/fixtures/` on purpose: that path is in
 * `.prettierignore`, so the commit hook cannot reformat the bytes the
 * comparison reads (a formatter owning the same file would make the golden
 * flip on every commit — declaration-and-executable-carrier §A7).
 *
 * Regeneration is explicit: `EXOSYNC_GOLDEN_UPDATE=1` rewrites the fixture,
 * any other run only compares.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";

import type {
  RestCommitRequest,
  RestCommitTransport,
  WatermarkRecord,
} from "../../../../src";

/** One request as it left the layer under test. Absent fields stay absent. */
export interface RecordedRequest {
  method: string;
  url: string;
  contentType?: string;
  acceptNotModified?: boolean;
  /** Response body mode (req 3649cd23); recorded only when the request sets it. */
  responseType?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** One scenario: the ordered requests plus the watermarks it left behind. */
export interface GoldenScenario {
  requests: RecordedRequest[];
  watermarks: Record<string, WatermarkRecord>;
  /**
   * The watermark FILE as stored on disk, byte for byte (CLI and plugin
   * layers — the core store is an in-memory map, its records are above).
   */
  watermarkFile?: string;
}

export interface GoldenFile {
  requirement: string;
  layer: string;
  scenarios: Record<string, GoldenScenario>;
}

export const GOLDEN_REQUIREMENT = "f54823ff-90d2-43be-9a8a-c6c8878509a0";

/** Placeholder written instead of the token value of an Authorization header. */
export const TOKEN_PLACEHOLDER = "<TOKEN>";

/**
 * `Bearer <token>` → `Bearer <TOKEN>`; a value without a scheme (a bare
 * token, as some providers send) is replaced whole. Never keeps a byte of the
 * credential.
 */
export function redactAuthorization(value: string): string {
  const m = /^(\S+)(\s+)\S/.exec(value);
  return m !== null ? `${m[1]}${m[2]}${TOKEN_PLACEHOLDER}` : TOKEN_PLACEHOLDER;
}

/** True only when the run was asked to rewrite the fixture. */
export function goldenUpdateRequested(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.EXOSYNC_GOLDEN_UPDATE === "1";
}

/**
 * Copy of a request in recording form: the field set and order are fixed so
 * the serialisation is stable. The token value of `Authorization` is replaced
 * by {@link TOKEN_PLACEHOLDER}; every other byte of every header is kept.
 */
export function toRecorded(req: {
  method: string;
  url: string;
  contentType?: string;
  acceptNotModified?: boolean;
  responseType?: string;
  headers?: Record<string, string>;
  body?: string;
}): RecordedRequest {
  const out: RecordedRequest = { method: req.method, url: req.url };
  if (req.contentType !== undefined) out.contentType = req.contentType;
  if (req.acceptNotModified !== undefined) {
    out.acceptNotModified = req.acceptNotModified;
  }
  if (req.responseType !== undefined) out.responseType = req.responseType;
  if (req.headers !== undefined) {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      headers[name] =
        name.toLowerCase() === "authorization" ? redactAuthorization(value) : value;
    }
    out.headers = headers;
  }
  if (req.body !== undefined) out.body = req.body;
  return out;
}

/** Wrap a core transport: every request is appended to `log`, then forwarded. */
export function recordTransport(inner: RestCommitTransport): {
  transport: RestCommitTransport;
  log: RecordedRequest[];
} {
  const log: RecordedRequest[] = [];
  const transport: RestCommitTransport = async (req: RestCommitRequest) => {
    log.push(toRecorded(req));
    return inner(req);
  };
  return { transport, log };
}

/** Plain-object snapshot of watermark records, keyed by repo key. */
export function watermarkSnapshot(
  records: ReadonlyMap<string, WatermarkRecord>,
): Record<string, WatermarkRecord> {
  const out: Record<string, WatermarkRecord> = {};
  for (const key of [...records.keys()].sort()) {
    out[key] = JSON.parse(JSON.stringify(records.get(key))) as WatermarkRecord;
  }
  return out;
}

/** The exact bytes a golden file is stored as. */
export function serializeGolden(golden: GoldenFile): string {
  return `${JSON.stringify(golden, null, 2)}\n`;
}

function serialize(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/**
 * Compare one scenario with its golden counterpart. Returns `null` when the
 * two serialise to the same bytes, otherwise a message naming the scenario and
 * the first differing request (or the watermark block).
 */
export function describeScenarioDiff(
  name: string,
  actual: GoldenScenario,
  expected: GoldenScenario | undefined,
): string | null {
  if (expected === undefined) {
    return `scenario "${name}": absent from the golden recording`;
  }
  if (serialize(actual) === serialize(expected)) return null;
  const n = Math.max(actual.requests.length, expected.requests.length);
  for (let i = 0; i < n; i++) {
    const a = actual.requests[i];
    const e = expected.requests[i];
    if (serialize(a) !== serialize(e)) {
      return [
        `scenario "${name}": request #${i + 1} differs from the golden recording`,
        `  golden: ${e === undefined ? "<none>" : serialize(e).replace(/\n\s*/g, " ")}`,
        `  actual: ${a === undefined ? "<none>" : serialize(a).replace(/\n\s*/g, " ")}`,
        `  (golden has ${expected.requests.length} request(s), actual ${actual.requests.length})`,
      ].join("\n");
    }
  }
  if (serialize(actual.watermarks) !== serialize(expected.watermarks)) {
    return [
      `scenario "${name}": watermarks differ from the golden recording`,
      `  golden: ${serialize(expected.watermarks).replace(/\n\s*/g, " ")}`,
      `  actual: ${serialize(actual.watermarks).replace(/\n\s*/g, " ")}`,
    ].join("\n");
  }
  return [
    `scenario "${name}": the watermark file bytes differ from the golden recording`,
    `  golden: ${JSON.stringify(expected.watermarkFile)}`,
    `  actual: ${JSON.stringify(actual.watermarkFile)}`,
  ].join("\n");
}

/** Read a golden file, or `null` when it does not exist yet. */
export function readGolden(file: string): GoldenFile | null {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf-8")) as GoldenFile;
}

/**
 * Finish a golden run: rewrite the fixture when asked to, otherwise require
 * the fixture to hold EXACTLY the recorded scenarios, byte for byte.
 */
export function finishGolden(file: string, recorded: GoldenFile): void {
  const bytes = serializeGolden(recorded);
  if (goldenUpdateRequested()) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, bytes, "utf-8");
    return;
  }
  if (!existsSync(file)) {
    throw new Error(
      `golden recording ${file} is missing — regenerate it explicitly with EXOSYNC_GOLDEN_UPDATE=1`,
    );
  }
  const stored = readFileSync(file, "utf-8");
  if (stored === bytes) return;
  const golden = JSON.parse(stored) as GoldenFile;
  const names = new Set([
    ...Object.keys(golden.scenarios),
    ...Object.keys(recorded.scenarios),
  ]);
  for (const name of [...names].sort()) {
    const recordedScenario = recorded.scenarios[name];
    if (recordedScenario === undefined) {
      throw new Error(`scenario "${name}": in the golden recording but not run`);
    }
    const diff = describeScenarioDiff(
      name,
      recordedScenario,
      golden.scenarios[name],
    );
    if (diff !== null) throw new Error(diff);
  }
  throw new Error(
    `golden recording ${file}: scenarios match but the file bytes differ (header fields or formatting)`,
  );
}
