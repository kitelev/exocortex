import { resolve } from "path";
import { lstatSync, realpathSync } from "fs";
import { POLICY_NAME, isPlainObject } from "../oauth/accessPolicy.js";
import {
  digest,
  fields,
  regularBytes,
  privateDirectory,
  refused,
  sha256,
  strictJson,
  uid,
} from "./policy.js";

export interface ViewSelection {
  uid: string;
  revision: string;
  active: boolean;
}
export interface PrincipalBinding {
  uid: string;
  view?: ViewSelection;
}
export interface ReadRealmConfig {
  realm: string;
  policyDir: string;
  policyDigest: string;
  sourceManifest: string;
  sourceDigest: string;
  principals: Map<string, PrincipalBinding>;
  revision: string;
}
function absolute(value: unknown): string {
  if (
    typeof value !== "string" ||
    resolve(value) !== value ||
    realpathSync.native(value) !== value
  )
    return refused();
  return value;
}
export function readRealmConfig(path: string): ReadRealmConfig {
  try {
    const raw = regularBytes(path, 64 * 1024, true);
    const m = fields(strictJson(raw), [
      "version",
      "realm",
      "policyDir",
      "policyDigest",
      "sourceManifest",
      "sourceDigest",
      "principals",
    ]);
    if (
      m.version !== 1 ||
      typeof m.realm !== "string" ||
      !POLICY_NAME.test(m.realm) ||
      !isPlainObject(m.principals)
    )
      return refused();
    const policyDir = privateDirectory(absolute(m.policyDir));
    const sourceManifest = absolute(m.sourceManifest);
    if (!lstatSync(sourceManifest).isFile()) return refused();
    const principals = new Map<string, PrincipalBinding>();
    for (const [owner, value] of Object.entries(m.principals)) {
      if (!POLICY_NAME.test(owner)) return refused();
      const p = fields(value, ["uid"], ["view"]);
      const binding: PrincipalBinding = { uid: uid(p.uid) };
      if (p.view !== undefined) {
        const v = fields(p.view, ["uid", "revision", "active"]);
        if (typeof v.active !== "boolean") return refused();
        binding.view = {
          uid: uid(v.uid),
          revision: digest(v.revision),
          active: v.active,
        };
      }
      if ([...principals.values()].some((b) => b.uid === binding.uid))
        return refused();
      principals.set(owner, binding);
    }
    if (principals.size > 128) return refused();
    return {
      realm: m.realm,
      policyDir,
      policyDigest: digest(m.policyDigest),
      sourceManifest,
      sourceDigest: digest(m.sourceDigest),
      principals,
      revision: sha256(raw),
    };
  } catch {
    return refused();
  }
}

export interface SourceFile {
  path: string;
  space: string;
  sha256: string;
}
export function folderOf(path: string): string {
  return path.split("/").slice(0, 3).join("/");
}
export function readSourceManifest(config: ReadRealmConfig): SourceFile[] {
  try {
    const raw = regularBytes(config.sourceManifest, 256 * 1024, true);
    if (sha256(raw) !== config.sourceDigest) return refused();
    const m = fields(strictJson(raw), ["version", "files"]);
    if (
      m.version !== 1 ||
      !Array.isArray(m.files) ||
      m.files.length === 0 ||
      m.files.length > 512
    )
      return refused();
    const paths = new Set<string>();
    const assets = new Set<string>();
    return m.files.map((row: unknown) => {
      const f = fields(row, ["path", "space", "sha256"]);
      if (
        typeof f.path !== "string" ||
        f.path.includes("\\") ||
        f.path.split("/").length < 4 ||
        !f.path.startsWith("assetspaces/") ||
        f.path
          .split("/")
          .some((p) => !p || p.startsWith(".") || !/^[A-Za-z0-9_.-]+$/.test(p))
      )
        return refused();
      const name = f.path.split("/").at(-1) ?? "";
      if (!name.endsWith(".md")) return refused();
      const id = uid(name.slice(0, -3));
      if (paths.has(f.path) || assets.has(id)) return refused();
      paths.add(f.path);
      assets.add(id);
      return { path: f.path, space: uid(f.space), sha256: digest(f.sha256) };
    });
  } catch {
    return refused();
  }
}
