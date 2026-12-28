import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { JSON_SCHEMA, load } from "js-yaml";
import {
  frontmatterBlockBody,
  MetadataHelpers,
  nameBasedUid,
} from "@kitelev/exocortex-core";
import { NodeFsAdapter } from "../adapters/NodeFsAdapter.js";
import { createCliCreationGateSession } from "./CreationGateCli.js";
import { withVaultLock } from "./store/vaultLock.js";

/** req 357efdab: existing EMS identities. The new field mapping is a trusted
 * adapter's schema contract, deliberately not a deployed ontology or default. */
export const SESSION_START_CLASS = "3feab043-cd2c-4bac-a2ec-fccf511e7aaa";
export const SESSION_END_CLASS = "952894d6-3fe0-4f9b-a149-4511b1b9e6f2";
const MODE = "session-event-append/v1";
const LIMIT = 256 * 1024;
const FILE_LIMIT = 2000;
const UID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface SessionEventRequest {
  kind: "start" | "end";
  effort: string;
  start?: string;
  requestId: string;
  effectiveAt: string;
}
export interface SessionEventSchema {
  mode: string;
  effort: string;
  start: string;
  profile: string;
  requestId: string;
}
export interface SourceProof {
  path: string;
  sha256: string;
}
export interface SessionEventGrant {
  actorUid: string;
  profileUid: string;
  vault: string;
  writerDirectory: string;
  writerOntologyUid: string;
  /** Explicit effective mode from the trusted host, not a caller input. */
  eventMode: true;
  schema: SessionEventSchema;
  effort: SourceProof;
  /** Class closure supplied by the trusted authority from its current TBox. */
  effortClasses: readonly string[];
  /** Exact authorized event sources, excluding unadmitted replica bytes. */
  admittedEvents: readonly SourceProof[];
  /** Must hold the authority/source generation stable across this callback and
   * verify current permission immediately before publication/receipt disclosure.
   * No production implementation of this port is installed in this slice. */
  assertCurrent(): Promise<void>;
}
export interface SessionEventAuthority {
  withGrant<T>(
    request: Readonly<SessionEventRequest>,
    run: (grant: SessionEventGrant) => Promise<T>,
  ): Promise<T>;
}
export interface SessionEventReceipt {
  eventUid: string;
  kind: "start" | "end";
  effort: string;
  start: string;
  effectiveAt: string;
  recordedAt: string;
  sha256: string;
}
export type AppendCheckpoint =
  | "before-stage"
  | "after-stage"
  | "before-publish"
  | "after-publish"
  | "before-receipt";
export interface AppendOptions {
  clock?: () => Date;
  checkpoint?: (point: AppendCheckpoint) => Promise<void>;
}
export class SessionEventRefusal extends Error {
  constructor(
    readonly code:
      | "denied"
      | "invalid-request"
      | "already-ended-in-known-view"
      | "collision"
      | "recovery-required",
  ) {
    super(code);
    this.name = "SessionEventRefusal";
  }
}
function refuse(code: SessionEventRefusal["code"]): never {
  throw new SessionEventRefusal(code);
}
function uid(value: unknown): string {
  if (typeof value !== "string" || !UID.test(value))
    return refuse("invalid-request");
  return value;
}
const link = (value: string): string => `[[${value}]]`;
const sha = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");
function ref(value: unknown): string {
  if (typeof value !== "string" || !/^\[\[[0-9a-f-]{36}\]\]$/.test(value))
    return refuse("denied");
  return uid(value.slice(2, -2));
}
function utc(value: unknown): string {
  if (typeof value !== "string") return refuse("invalid-request");
  const parts =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    );
  if (!parts) return refuse("invalid-request");
  const wall = new Date(parts[1] + (parts[2] ?? "") + "Z");
  const result = new Date(value);
  if (
    !Number.isFinite(wall.getTime()) ||
    wall.toISOString().slice(0, 19) !== parts[1] ||
    !Number.isFinite(result.getTime())
  )
    return refuse("invalid-request");
  const normalized = result.toISOString();
  // Offset conversion can cross the four-digit ISO year boundary. Reject
  // before staging; fixed-width canonical UTC is also the ordering contract.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(normalized))
    return refuse("invalid-request");
  return normalized;
}
function validateRequest(request: SessionEventRequest): SessionEventRequest {
  if (request.kind !== "start" && request.kind !== "end")
    return refuse("invalid-request");
  if (
    (request.kind === "start" && request.start !== undefined) ||
    (request.kind === "end" && request.start === undefined)
  )
    return refuse("invalid-request");
  return {
    kind: request.kind,
    effort: uid(request.effort),
    requestId: uid(request.requestId),
    effectiveAt: utc(request.effectiveAt),
    ...(request.start === undefined ? {} : { start: uid(request.start) }),
  };
}
function validateSchema(schema: SessionEventSchema): void {
  const fields = [
    schema.mode,
    schema.effort,
    schema.start,
    schema.profile,
    schema.requestId,
  ];
  if (
    new Set(fields).size !== fields.length ||
    fields.some(
      (key) =>
        !/^[a-zA-Z][a-zA-Z0-9]*__[a-zA-Z][a-zA-Z0-9_]*$/.test(key) ||
        [
          "exo__Asset_uid",
          "exo__Asset_createdAt",
          "exo__Asset_updatedAt",
          "exo__Asset_createdBy",
          "exo__Asset_isDefinedBy",
          "exo__Instance_class",
          "exo__Asset_label",
          "exo__Event_timestamp",
        ].includes(key),
    )
  )
    refuse("denied");
}
function eventUid(actor: string, profile: string, requestId: string): string {
  return nameBasedUid(JSON.stringify([MODE, actor, profile, requestId]));
}
function classes(fm: Record<string, unknown>): string[] {
  const values = fm.exo__Instance_class;
  if (!Array.isArray(values) || values.length === 0) return refuse("denied");
  return values.map(ref);
}
function decode(bytes: Buffer): Record<string, unknown> {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const body = frontmatterBlockBody(text);
  if (body === null || body === undefined) return refuse("denied");
  const data: unknown = load(body, { schema: JSON_SCHEMA });
  if (!data || typeof data !== "object" || Array.isArray(data))
    return refuse("denied");
  return data as Record<string, unknown>;
}
function inDirectory(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}
async function checkedDirectory(value: string): Promise<string> {
  if (
    resolve(value) !== value ||
    (await fs.realpath(value)) !== value ||
    !(await fs.lstat(value)).isDirectory()
  )
    return refuse("denied");
  return value;
}
function enoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}
async function readOptional(path: string): Promise<Buffer | undefined> {
  let handle;
  try {
    handle = await fs.open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (enoent(error)) return undefined;
    throw error;
  }
  try {
    const before = await handle.stat();
    if (
      !before.isFile() ||
      before.size > LIMIT ||
      (await fs.realpath(path)) !== path
    )
      return refuse("recovery-required");
    const buf = Buffer.alloc(before.size);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const after = await handle.stat();
    const named = await fs.lstat(path);
    if (
      bytesRead !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      named.ino !== before.ino ||
      named.dev !== before.dev ||
      !named.isFile()
    )
      return refuse("recovery-required");
    return buf;
  } finally {
    await handle.close();
  }
}
async function provedFile(proof: SourceProof): Promise<Buffer> {
  if (
    resolve(proof.path) !== proof.path ||
    !/^[0-9a-f]{64}$/.test(proof.sha256)
  )
    return refuse("denied");
  const bytes = await readOptional(proof.path);
  if (!bytes || sha(bytes) !== proof.sha256) return refuse("denied");
  return bytes;
}
async function syncDirectory(dir: string): Promise<void> {
  const handle = await fs.open(
    dir,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function existingPrivateDirectory(
  parent: string,
  name: string,
): Promise<string | undefined> {
  const path = join(parent, name);
  try {
    await fs.lstat(path);
  } catch (error) {
    if (enoent(error)) return undefined;
    throw error;
  }
  await checkedDirectory(path);
  const st = await fs.lstat(path);
  if (
    (st.mode & 0o077) !== 0 ||
    (process.getuid && st.uid !== process.getuid())
  )
    return refuse("denied");
  return path;
}
async function privateDirectory(parent: string, name: string): Promise<string> {
  const path = join(parent, name);
  try {
    await fs.mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const checked = await existingPrivateDirectory(parent, name);
  if (!checked) return refuse("recovery-required");
  await syncDirectory(parent);
  return checked;
}
async function findJournal(
  vault: string,
  directory: string,
): Promise<string | undefined> {
  const control = await checkedDirectory(join(vault, ".exocortex"));
  const base = await existingPrivateDirectory(control, "session-event-append");
  return base && existingPrivateDirectory(base, sha(Buffer.from(directory)));
}
async function localJournal(vault: string, directory: string): Promise<string> {
  const control = await checkedDirectory(join(vault, ".exocortex"));
  const base = await privateDirectory(control, "session-event-append");
  return privateDirectory(base, sha(Buffer.from(directory)));
}
async function syncFile(path: string): Promise<void> {
  const handle = await fs.open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await handle.stat()).isFile()) refuse("recovery-required");
    await handle.sync();
  } finally {
    await handle.close();
  }
}
/** Atomic complete-byte staging. Refuse filesystems without no-replace link
 * or directory sync; never degrade to an overwriting rename/writeFile. */
async function stage(
  path: string,
  bytes: Buffer,
  beforeLink?: () => Promise<void>,
  afterLink?: () => Promise<void>,
): Promise<void> {
  const temp = join(dirname(path), `.session-event-${randomUUID()}.tmp`);
  const handle = await fs.open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforeLink?.();
    await fs.link(temp, path);
    await afterLink?.();
    await syncDirectory(dirname(path));
  } finally {
    await fs.unlink(temp);
    await syncDirectory(dirname(path));
  }
}
function encode(
  request: SessionEventRequest,
  actor: string,
  profile: string,
  ontology: string,
  schema: SessionEventSchema,
  recordedAt: string,
): Buffer {
  const id = eventUid(actor, profile, request.requestId);
  const label =
    request.kind === "start" ? "Session start event" : "Session end event";
  const data: Record<string, unknown> = {
    exo__Asset_uid: id,
    exo__Asset_createdAt: recordedAt,
    exo__Asset_updatedAt: recordedAt,
    exo__Asset_createdBy: link(actor),
    exo__Asset_isDefinedBy: link(ontology),
    exo__Instance_class: [
      link(request.kind === "start" ? SESSION_START_CLASS : SESSION_END_CLASS),
    ],
    exo__Asset_label: label,
    aliases: [label],
    exo__Event_timestamp: request.effectiveAt,
    [schema.mode]: MODE,
    [schema.effort]: link(request.effort),
    [schema.profile]: link(profile),
    [schema.requestId]: request.requestId,
  };
  if (request.start) data[schema.start] = link(request.start);
  return Buffer.from(MetadataHelpers.buildFileContent(data, ""), "utf8");
}
interface ParsedEvent {
  uid: string;
  actor: string;
  profile: string;
  ontology: string;
  request: SessionEventRequest;
  recordedAt: string;
  bytes: Buffer;
}
function parseEvent(
  bytes: Buffer,
  schema: SessionEventSchema,
): ParsedEvent | undefined {
  const fm = decode(bytes);
  if (fm[schema.mode] !== MODE) return undefined; // historical area-only event, never reinterpret
  const cls = classes(fm);
  if (
    cls.length !== 1 ||
    (cls[0] !== SESSION_START_CLASS && cls[0] !== SESSION_END_CLASS)
  )
    return refuse("denied");
  const actor = ref(fm.exo__Asset_createdBy),
    profile = ref(fm[schema.profile]);
  const ontology = ref(fm.exo__Asset_isDefinedBy);
  const request = validateRequest({
    kind: cls[0] === SESSION_START_CLASS ? "start" : "end",
    effort: ref(fm[schema.effort]),
    requestId: uid(fm[schema.requestId]),
    effectiveAt: utc(fm.exo__Event_timestamp),
    ...(fm[schema.start] === undefined ? {} : { start: ref(fm[schema.start]) }),
  });
  const recordedAt = utc(fm.exo__Asset_createdAt);
  const id = uid(fm.exo__Asset_uid);
  if (
    id !== eventUid(actor, profile, request.requestId) ||
    !bytes.equals(encode(request, actor, profile, ontology, schema, recordedAt))
  )
    return refuse("collision");
  return { uid: id, actor, profile, ontology, request, recordedAt, bytes };
}
function exactRequest(
  event: ParsedEvent | undefined,
  request: SessionEventRequest,
  actor: string,
  profile: string,
  ontology: string,
): ParsedEvent {
  if (
    !event ||
    event.actor !== actor ||
    event.profile !== profile ||
    event.ontology !== ontology ||
    JSON.stringify(event.request) !== JSON.stringify(request)
  )
    return refuse("collision");
  return event;
}
function receipt(event: ParsedEvent): SessionEventReceipt {
  return {
    eventUid: event.uid,
    kind: event.request.kind,
    effort: event.request.effort,
    start: event.request.start ?? event.uid,
    effectiveAt: event.request.effectiveAt,
    recordedAt: event.recordedAt,
    sha256: sha(event.bytes),
  };
}
async function loadAdmitted(
  grant: SessionEventGrant,
  directory: string,
): Promise<Map<string, ParsedEvent>> {
  const paths = await fs.readdir(directory);
  if (paths.length + grant.admittedEvents.length > FILE_LIMIT)
    return refuse("denied");
  const result = new Map<string, ParsedEvent>();
  const add = (bytes: Buffer): void => {
    const e = parseEvent(bytes, grant.schema);
    if (!e) return;
    const prior = result.get(e.uid);
    if (prior && !prior.bytes.equals(e.bytes)) return refuse("collision");
    result.set(e.uid, e);
  };
  for (const file of paths) {
    if (!file.endsWith(".md")) continue;
    const b = await readOptional(join(directory, file));
    if (!b) return refuse("recovery-required");
    add(b);
  }
  for (const proof of grant.admittedEvents) add(await provedFile(proof));
  return result;
}
async function checkEffort(
  grant: SessionEventGrant,
  request: SessionEventRequest,
): Promise<void> {
  const fm = decode(await provedFile(grant.effort));
  if (
    fm.exo__Asset_uid !== request.effort ||
    !classes(fm).some((c) => grant.effortClasses.includes(c))
  )
    refuse("denied");
}
function checkEnd(
  request: SessionEventRequest,
  events: Map<string, ParsedEvent>,
): void {
  if (request.kind === "start") return;
  const start = events.get(request.start!);
  if (
    !start ||
    start.request.kind !== "start" ||
    start.request.effort !== request.effort
  )
    return refuse("denied");
  if (request.effectiveAt < start.request.effectiveAt)
    return refuse("invalid-request");
  for (const e of events.values()) {
    if (
      e.request.kind === "end" &&
      e.request.start === request.start &&
      e.request.effort === request.effort
    )
      return refuse("already-ended-in-known-view");
  }
}
// The shared vault lock rejects same-PID recursive acquisition. Queue
// independent in-process calls per canonical vault before acquiring it.
const localTails = new Map<string, Promise<void>>();
async function locallySerial<T>(
  vault: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = localTails.get(vault) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  const tail = previous.then(() => held);
  localTails.set(vault, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (localTails.get(vault) === tail) localTails.delete(vault);
  }
}
async function current(grant: SessionEventGrant): Promise<void> {
  try {
    await grant.assertCurrent();
  } catch {
    refuse("denied");
  }
}
/** The trusted authority port is mandatory; the normal CLI has no default
 * adapter. Whole-writer vault lock serializes same occurrence admission (and
 * coordinates existing cooperating mount/sync). The authority must also pin
 * external admitted source revisions; this is not a distributed lock. */
export async function appendSessionEvent(
  raw: SessionEventRequest,
  authority: SessionEventAuthority | undefined,
  options: AppendOptions = {},
): Promise<SessionEventReceipt> {
  if (!authority) return refuse("denied");
  const request = validateRequest(raw);
  return authority.withGrant(Object.freeze(request), async (grant) => {
    const actor = uid(grant.actorUid),
      profile = uid(grant.profileUid);
    const ontology = uid(grant.writerOntologyUid);
    if (grant.eventMode !== true) return refuse("denied");
    validateSchema(grant.schema);
    const vault = await checkedDirectory(grant.vault);
    const directory = await checkedDirectory(grant.writerDirectory);
    if (!inDirectory(vault, directory)) return refuse("denied");
    const id = eventUid(actor, profile, request.requestId);
    const final = join(directory, id + ".md");
    const point = async (p: AppendCheckpoint): Promise<void> => {
      await options.checkpoint?.(p);
    };
    return locallySerial(vault, () =>
      withVaultLock(vault, "session-event-append", async () => {
        await current(grant);
        await checkEffort(grant, request);
        // Technical intent/receipt and occurrence arbitration stay outside the
        // writer AssetSpace (never syncable graph assets). The containing vault
        // and its control root belong to the trusted local host.
        const previousJournal = await findJournal(vault, directory);
        const existing = await readOptional(final);
        const previousIntent =
          previousJournal &&
          (await readOptional(join(previousJournal, id + ".intent")));
        // Validate the trusted recording clock before creating a journal or
        // an intent. A replay needs the original bytes, not a fresh clock.
        let recordedAt: string | undefined;
        if (!existing && !previousIntent) {
          const observed = options.clock?.() ?? new Date();
          if (!Number.isFinite(observed.getTime()))
            return refuse("invalid-request");
          recordedAt = utc(observed.toISOString());
        }
        if (existing && !previousJournal) return refuse("recovery-required");
        const journal =
          previousJournal ?? (await localJournal(vault, directory));
        const pending = join(journal, id + ".intent");
        const claim = request.start
          ? join(journal, request.start + ".end-claim")
          : undefined;
        const claimBytes = (bytes: Buffer): Buffer =>
          Buffer.from(
            JSON.stringify({ eventUid: id, intentSha256: sha(bytes) }) + "\n",
          );
        const events = await loadAdmitted(grant, directory);
        if (existing) {
          const e = exactRequest(
            parseEvent(existing, grant.schema),
            request,
            actor,
            profile,
            ontology,
          );
          const staged = await readOptional(pending);
          if (!staged) return refuse("recovery-required");
          if (!staged.equals(existing)) return refuse("collision");
          if (claim) {
            const held = await readOptional(claim);
            if (!held || !held.equals(claimBytes(existing)))
              return refuse("recovery-required");
            await syncFile(claim);
          }
          await syncFile(pending);
          await syncDirectory(journal);
          await syncFile(final);
          await syncDirectory(directory);
          await current(grant);
          await point("before-receipt");
          await current(grant);
          return receipt(e);
        }
        if (events.has(id)) return refuse("collision"); // another admitted location cannot be overwritten or silently remapped
        checkEnd(request, events);
        let bytes = await readOptional(pending);
        if (bytes)
          exactRequest(
            parseEvent(bytes, grant.schema),
            request,
            actor,
            profile,
            ontology,
          );
        else {
          bytes = encode(
            request,
            actor,
            profile,
            ontology,
            grant.schema,
            recordedAt ?? refuse("recovery-required"),
          );
          await point("before-stage");
          await current(grant);
          // Apply the same assembled-candidate creation gate as cli create.
          await createCliCreationGateSession(
            new NodeFsAdapter(vault),
          ).assertAllowed(relative(vault, final), bytes.toString("utf8"));
          await stage(pending, bytes);
        }
        await point("after-stage");
        // Recheck the current admitted snapshot and canonical gate before the
        // irreversible no-replace publish, including a recovered pending intent.
        await createCliCreationGateSession(
          new NodeFsAdapter(vault),
        ).assertAllowed(relative(vault, final), bytes.toString("utf8"));
        await point("before-publish");
        const candidateBytes = bytes;
        await stage(
          final,
          candidateBytes,
          async () => {
            // The complete final temp inode has already been fsynced. Re-evaluate
            // admission immediately before the irreversible no-replace link.
            await checkEffort(grant, request);
            const fresh = await loadAdmitted(grant, directory);
            if (fresh.has(id)) refuse("collision");
            checkEnd(request, fresh);
            const verified = await readOptional(pending);
            if (!verified || !verified.equals(candidateBytes))
              return refuse("recovery-required");
            await syncFile(pending);
            if (claim) {
              // Defense in depth: no-replace occurrence claim, in addition to
              // cooperating lock admission. Even a stale-lock recovery race may
              // not commit two distinct ENDs in the SAME writer directory.
              const expected = claimBytes(candidateBytes);
              const held = await readOptional(claim);
              if (!held) await stage(claim, expected, () => current(grant));
              else if (!held.equals(expected))
                return refuse("recovery-required");
              await syncFile(claim);
              await syncDirectory(journal);
              await checkEffort(grant, request);
              checkEnd(request, await loadAdmitted(grant, directory));
            }
            await current(grant);
          },
          () => point("after-publish"),
        );
        const committed = await readOptional(final);
        if (!committed || !committed.equals(candidateBytes))
          return refuse("recovery-required");
        await point("before-receipt");
        await current(grant);
        return receipt(
          exactRequest(
            parseEvent(committed, grant.schema),
            request,
            actor,
            profile,
            ontology,
          ),
        );
      }),
    );
  });
}
