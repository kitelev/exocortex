/**
 * A1 read-realm graph policy. Only this supported declarative policy shape is
 * compiled. The policy source and active digest are supplied by the trusted
 * administrator, never by a served graph, client argument or layout.
 */
import { createHash } from "crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
} from "fs";
import { join, resolve } from "path";
import * as yaml from "js-yaml";
import { matchFrontmatterBlock } from "@kitelev/exocortex-core";
import {
  isPlainObject,
  repeatedKey,
  POLICY_NAME,
} from "../oauth/accessPolicy.js";

export const UID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SHA = /^[0-9a-f]{64}$/;
export const OPERATIONS = [
  "ReadMetadata",
  "ReadBody",
  "Query",
  "ExecuteNamedQuery",
] as const;
export type ReadOperation = (typeof OPERATIONS)[number];
export interface Target {
  uid: string;
  space: string;
  classUid: string;
}
export interface CompiledPolicy {
  decide(principal: string, operation: ReadOperation, target: Target): boolean;
}
export function refused(): never {
  throw new Error("authorized read realm unavailable");
}
export function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}
export function privateDirectory(path: string): string {
  if (resolve(path) !== path || realpathSync.native(path) !== path)
    return refused();
  const st = lstatSync(path);
  if (
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    (st.mode & 0o077) !== 0 ||
    (process.getuid && st.uid !== process.getuid())
  )
    return refused();
  return path;
}
function same(
  a: ReturnType<typeof fstatSync>,
  b: ReturnType<typeof fstatSync>,
): boolean {
  return (
    a.ino === b.ino &&
    a.dev === b.dev &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.nlink === b.nlink
  );
}
/** Bounded, nofollow, single-link ordinary file. Parent realpath must also match. */
export function regularBytes(
  path: string,
  limit: number,
  ownerOnly: boolean,
): Buffer {
  if (resolve(path) !== path) return refused();
  // Descriptor first: no check-then-open pathname. Open without following the
  // leaf link or blocking on a FIFO, authorize the exact opened inode before
  // reading a byte, then ensure the pathname still identifies that inode.
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const a = fstatSync(fd);
    if (
      !a.isFile() ||
      a.nlink !== 1 ||
      a.size > limit ||
      (ownerOnly &&
        ((a.mode & 0o077) !== 0 ||
          (process.getuid && a.uid !== process.getuid()))) ||
      realpathSync.native(path) !== path ||
      !same(a, lstatSync(path))
    )
      return refused();
    const out = Buffer.alloc(a.size + 1);
    let used = 0;
    while (used < out.length) {
      const n = readSync(fd, out, used, out.length - used, null);
      if (n === 0) break;
      used += n;
    }
    if (
      used !== a.size ||
      !same(a, fstatSync(fd)) ||
      realpathSync.native(path) !== path ||
      !same(a, lstatSync(path))
    )
      return refused();
    return out.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}
export function strictJson<T>(bytes: Buffer): T {
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const value: unknown = JSON.parse(decoded);
  if (repeatedKey(decoded) !== undefined) return refused();
  return value as T;
}
export function fields(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (
    !isPlainObject(value) ||
    Object.keys(value).some(
      (k) => !required.includes(k) && !optional.includes(k),
    ) ||
    required.some((k) => !Object.prototype.hasOwnProperty.call(value, k))
  )
    return refused();
  return value;
}
export function uid(value: unknown): string {
  if (typeof value !== "string" || !UID.test(value)) return refused();
  return value;
}
export function digest(value: unknown): string {
  if (typeof value !== "string" || !SHA.test(value)) return refused();
  return value;
}
export function ref(value: unknown): string {
  if (typeof value !== "string") return refused();
  const m = /^\[\[([0-9a-f-]{36})\]\]$/.exec(value);
  return uid(m?.[1]);
}
function refs(value: unknown): string[] {
  const vs = Array.isArray(value) ? value : [value];
  if (vs.length === 0 || vs.length > 128) return refused();
  const out = vs.map(ref);
  if (new Set(out).size !== out.length) return refused();
  return out;
}
export function asset(bytes: Buffer): {
  m: Record<string, unknown>;
  body: string;
} {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const block = matchFrontmatterBlock(text);
  if (!block) return refused();
  const remainder = text.slice(block.blockEnd);
  // Shared fence matcher recognizes the block; A1 additionally requires a
  // complete closing fence line, rather than accepting trailing characters.
  if (remainder !== "" && !/^(?:\r\n|\r|\n)/.test(remainder)) return refused();
  const m: unknown = yaml.load(block.body, { schema: yaml.JSON_SCHEMA });
  if (!isPlainObject(m)) return refused();
  return { m, body: remainder.replace(/^(?:\r\n|\r|\n)/, "") };
}
export function digestPolicyRecords(
  records: ReadonlyMap<string, Buffer>,
): string {
  return sha256(
    JSON.stringify(
      [...records]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, bytes]) => [name, sha256(bytes)]),
    ),
  );
}
interface Selector {
  spaces: string[];
  classes?: string[];
  assets?: string[];
}
interface Rule {
  principals: string[];
  selector: Selector;
  operations: ReadOperation[];
  effect: "Allow" | "Deny";
}
const META = [
  "exo__Asset_label",
  "exo__Asset_createdAt",
  "exo__Asset_updatedAt",
  "exo__Asset_isDefinedBy",
  "exo__Asset_createdBy",
  "aliases",
];
const REQUIRED = ["exo__Asset_uid", "exo__Instance_class"];

export function compilePolicy(
  directory: string,
  revision: string,
  realm: string,
): CompiledPolicy {
  try {
    privateDirectory(directory);
    digest(revision);
    if (!POLICY_NAME.test(realm)) return refused();
    const files = readdirSync(directory).sort();
    if (files.length === 0 || files.length > 256) return refused();
    const records = new Map<string, Buffer>();
    for (const name of files) {
      if (!name.endsWith(".md") || !UID.test(name.slice(0, -3)))
        return refused();
      records.set(name, regularBytes(join(directory, name), 32 * 1024, true));
    }
    if (digestPolicyRecords(records) !== revision) return refused();
    const principals = new Set<string>();
    const selectors = new Map<string, Selector>();
    const pending: Record<string, unknown>[] = [];
    let policyUid: string | undefined;
    for (const [name, bytes] of records) {
      const { m, body } = asset(bytes);
      const id = uid(m.exo__Asset_uid);
      if (name !== id + ".md" || body.trim() !== "") return refused();
      const classes = Array.isArray(m.exo__Instance_class)
        ? m.exo__Instance_class
        : [m.exo__Instance_class];
      if (classes.length !== 1) return refused();
      switch (classes[0]) {
        case "[[authz__Policy]]":
          fields(m, [...REQUIRED, "authz__Policy_resource"], META);
          if (policyUid || m.authz__Policy_resource !== realm) return refused();
          policyUid = id;
          break;
        case "[[authz__Principal]]":
          fields(m, REQUIRED, [...META, "authz__Principal_agentRef"]);
          if (m.authz__Principal_agentRef !== undefined)
            ref(m.authz__Principal_agentRef);
          principals.add(id);
          break;
        case "[[authz__ResourceSelector]]": {
          fields(
            m,
            [...REQUIRED, "authz__ResourceSelector_space"],
            [
              ...META,
              "authz__ResourceSelector_class",
              "authz__ResourceSelector_asset",
              "authz__ResourceSelector_allWithinSpace",
            ],
          );
          const spaces = refs(m.authz__ResourceSelector_space);
          const classes =
            m.authz__ResourceSelector_class === undefined
              ? undefined
              : refs(m.authz__ResourceSelector_class);
          const assets =
            m.authz__ResourceSelector_asset === undefined
              ? undefined
              : refs(m.authz__ResourceSelector_asset);
          if (
            !classes &&
            !assets &&
            m.authz__ResourceSelector_allWithinSpace !== true
          )
            return refused();
          if (
            m.authz__ResourceSelector_allWithinSpace !== undefined &&
            m.authz__ResourceSelector_allWithinSpace !== true
          )
            return refused();
          selectors.set(id, { spaces, classes, assets });
          break;
        }
        case "[[authz__Rule]]":
          fields(
            m,
            [
              ...REQUIRED,
              "authz__Rule_policy",
              "authz__Rule_principal",
              "authz__Rule_selector",
              "authz__Rule_effect",
              "authz__Rule_operation",
            ],
            META,
          );
          pending.push(m);
          break;
        default:
          return refused();
      }
    }
    if (policyUid === undefined || principals.size === 0) return refused();
    const rules: Rule[] = pending.map((m) => {
      if (ref(m.authz__Rule_policy) !== policyUid) return refused();
      const ps = refs(m.authz__Rule_principal);
      const selector = selectors.get(ref(m.authz__Rule_selector));
      if (!selector || ps.some((p) => !principals.has(p))) return refused();
      const effect = m.authz__Rule_effect;
      if (effect !== "Allow" && effect !== "Deny") return refused();
      const ops: unknown[] = Array.isArray(m.authz__Rule_operation)
        ? m.authz__Rule_operation
        : [m.authz__Rule_operation];
      if (
        ops.length === 0 ||
        ops.some(
          (o) =>
            typeof o !== "string" || !OPERATIONS.includes(o as ReadOperation),
        ) ||
        new Set(ops).size !== ops.length
      )
        return refused();
      return {
        principals: ps,
        selector,
        operations: ops as ReadOperation[],
        effect,
      };
    });
    return {
      decide(principal, operation, target) {
        if (
          !principals.has(principal) ||
          !OPERATIONS.includes(operation) ||
          !UID.test(target.uid) ||
          !UID.test(target.space) ||
          !UID.test(target.classUid)
        )
          return false;
        let allow = false;
        for (const rule of rules) {
          const s = rule.selector;
          if (
            !rule.principals.includes(principal) ||
            !rule.operations.includes(operation) ||
            !s.spaces.includes(target.space) ||
            (s.classes && !s.classes.includes(target.classUid)) ||
            (s.assets && !s.assets.includes(target.uid))
          )
            continue;
          if (rule.effect === "Deny") return false;
          allow = true;
        }
        return allow;
      },
    };
  } catch {
    return refused();
  }
}
