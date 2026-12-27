import { readFile, readdir } from "node:fs/promises";
import { join, sep } from "node:path";
import {
  extractAssetReference,
  frontmatterBlockBody,
  parseYamlFrontmatterTolerant,
} from "@kitelev/exocortex-core";
import type { NodeFsAdapter } from "../adapters/NodeFsAdapter.js";
import {
  isNodeModulesPath,
  isTemplatesPath,
} from "../utils/vaultPathFilters.js";
import {
  ASSET_SPACE_CLASS_UID,
  PROFILE_CLASS_UID,
} from "./CliProfileResolver.js";
import { ONTOLOGY_CLASS_UID } from "../commands/audit-ontology-imports.js";
import { detectCyclicComponents, type AssetRef } from "./dependencyCycles.js";
import type { AdjacencyMap } from "./ontologyImportsGraph.js";

const definitions = {
  assetspace: {
    id: ASSET_SPACE_CLASS_UID,
    name: "exo__AssetSpace",
    predicate: "exo__AssetSpace_dependsOn",
  },
  profile: {
    id: PROFILE_CLASS_UID,
    name: "exo__Profile",
    predicate: "exo__Profile_imports",
  },
  ontology: {
    id: ONTOLOGY_CLASS_UID,
    name: "exo__Ontology",
    predicate: "exo__Ontology_imports",
  },
};
export type Level = keyof typeof definitions;
export const levels = Object.keys(definitions) as Level[];
type Diagnostic = {
  code: string;
  message: string;
  path?: string;
  predicate?: string;
  ref?: string;
  candidates?: AssetRef[];
};
type Metadata = Record<string, unknown>;
interface RecordRef extends AssetRef {
  metadata: Metadata;
  classes: Set<string>;
}
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value == null ? [] : [value];
}
function reference(value: unknown) {
  if (typeof value !== "string") return "";
  const raw = value.trim();
  if (raw.startsWith("[[") !== raw.endsWith("]]")) return "";
  if (!raw.startsWith("[[") && raw.includes("|")) return "";
  const target = extractAssetReference(raw)?.split("#")[0].trim() ?? "";
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(target) ||
    target.includes("[[") ||
    target.includes("]]")
  )
    return "";
  return uuid.test(target) ? target.toLowerCase() : target;
}
// Only the native Windows separator is a separator. On POSIX a backslash
// is a literal filename character, distinct from a nested slash path.
function slashPath(path: string): string {
  return sep === "\\" ? path.replace(/\\/g, "/") : path;
}
function asRef({ uid, label, path }: AssetRef): AssetRef {
  return { uid, label, path };
}
type Index = Map<string, RecordRef[]>;
function add(index: Index, key: string, record: RecordRef) {
  const bucket = index.get(key);
  if (bucket) bucket.push(record);
  else index.set(key, [record]);
}
class Snapshot {
  readonly records: RecordRef[] = [];
  readonly byUid: Index = new Map();
  readonly names: Index = new Map();
  readonly paths = new Map<string, RecordRef>();
  readonly diagnostics: Diagnostic[] = [];
  index(path: string, metadata: Metadata) {
    const ids = list(metadata.exo__Asset_uid);
    const id =
      ids.length === 1 && typeof ids[0] === "string"
        ? ids[0].trim().toLowerCase()
        : "";
    const uid = uuid.test(id) ? id : "";
    const label = list(metadata.exo__Asset_label).find(
      (v) => typeof v === "string" && v.trim(),
    );
    const record = {
      path,
      uid,
      label: typeof label === "string" ? label.trim() : path,
      metadata,
      classes: new Set(list(metadata.exo__Instance_class).map(reference)),
    };
    this.records.push(record);
    this.paths.set(path, record);
    if (uid) add(this.byUid, uid, record);
    const names = new Set([
      path.slice(path.lastIndexOf("/") + 1, -3),
      label,
      ...list(metadata.aliases),
    ]);
    for (const name of names)
      if (typeof name === "string" && name.trim())
        add(this.names, name.trim(), record);
  }
  resolve(ref: string) {
    if (uuid.test(ref)) return this.byUid.get(ref) ?? [];
    const pathRef = slashPath(ref);
    const name = pathRef.replace(/\.md$/, "");
    if (pathRef.includes("/")) {
      // A qualified path is an exact vault-relative declaration, not a
      // hint to search for its basename elsewhere. Never canonicalize
      // absolute, traversal or empty segments into another descriptor.
      if (
        pathRef
          .split("/")
          .some((part) => !part || part === "." || part === "..")
      )
        return [];
      const exact = this.paths.get(name + ".md");
      return exact ? [exact] : [];
    }
    if (pathRef.endsWith(".md")) {
      const exact = this.paths.get(name + ".md");
      if (exact) return [exact];
    }
    // Bare labels, aliases and basenames keep the existing unique lookup.
    return [...new Set(this.names.get(name) ?? [])];
  }
}

type AuditReader = Pick<NodeFsAdapter, "getMarkdownFiles" | "readFile"> & {
  enumerationDiagnostics?: Diagnostic[];
};

// Match the shared hidden/template/node_modules exclusions. Explicit directory
// enumeration surfaces access errors and treats vault paths literally. Links
// beneath the selected root are incomplete evidence, not traversable inputs:
// inspecting a link target to classify its type would cross that boundary.
function auditReader(root: string): AuditReader {
  const enumerationDiagnostics: Diagnostic[] = [];
  return {
    enumerationDiagnostics,
    // The enumeration yields literal root-relative paths; avoid the shared
    // adapter's compatibility heuristic for stripped absolute paths.
    readFile: (path: string) => readFile(join(root, path), "utf8"),
    async getMarkdownFiles() {
      enumerationDiagnostics.length = 0;
      const files: string[] = [];
      const pending = [""];
      while (pending.length) {
        const dir = pending.pop()!;
        for (const entry of await readdir(join(root, dir), {
          withFileTypes: true,
        })) {
          if (entry.name.startsWith(".")) continue;
          const path = dir ? dir + "/" + entry.name : entry.name;
          if (isTemplatesPath(path) || isNodeModulesPath(path)) continue;
          if (entry.isSymbolicLink()) {
            enumerationDiagnostics.push({
              code: "symbolic-link",
              path,
              message:
                "Cannot audit symbolic link without following its target",
            });
          } else if (entry.isDirectory()) {
            pending.push(path);
          } else if (entry.isFile() && entry.name.endsWith(".md")) {
            files.push(path);
          }
        }
      }
      return files;
    },
  };
}

async function load(adapter: AuditReader) {
  // The caching adapter discards read and parse failures. Keep these
  // separate from ordinary Markdown that has no frontmatter.
  const snapshot = new Snapshot();
  const markdownFiles = await adapter.getMarkdownFiles();
  snapshot.diagnostics.push(...(adapter.enumerationDiagnostics ?? []));
  for (const path of [...new Set(markdownFiles.map(slashPath))].sort()) {
    if (isTemplatesPath(path) || isNodeModulesPath(path)) continue;
    let content: string;
    try {
      content = await adapter.readFile(path);
    } catch {
      snapshot.diagnostics.push({
        code: "read-error",
        path,
        message: "Cannot read Markdown file",
      });
      continue;
    }
    const body = frontmatterBlockBody(content);
    if (body === null) {
      if (
        /^\uFEFF*---(?:\r|\n)/.test(content) &&
        !/^\uFEFF*---(?:\r\n|\r|\n)---(?:\r|\n|$)/.test(content)
      )
        snapshot.diagnostics.push({
          code: "unterminated",
          path,
          message: "Missing closing frontmatter fence",
        });
      continue;
    }
    if (!body.trim()) continue;
    const metadata = parseYamlFrontmatterTolerant(body, path);
    if (metadata === null) {
      snapshot.diagnostics.push({
        code: "invalid-yaml",
        path,
        message: "Invalid frontmatter mapping",
      });
      continue;
    }
    snapshot.index(path, metadata);
  }
  // Enumeration order varies with the filesystem. Keep a stable report
  // without reading targets, including when ordinary files also fail.
  snapshot.diagnostics.sort((a, b) => {
    for (const field of ["path", "code", "ref"] as const) {
      const x = a[field] ?? "";
      const y = b[field] ?? "";
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  });
  return snapshot;
}

function analyze(snapshot: Snapshot, level: Level) {
  const { predicate, id, name } = definitions[level];
  const diagnostics: Diagnostic[] = [];
  const nodes = new Map<string, AssetRef>();
  const adjacency: AdjacencyMap = new Map();
  const sources: RecordRef[] = [];
  for (const r of snapshot.records) {
    if (!r.classes.has(id) && !r.classes.has(name)) {
      if (Object.prototype.hasOwnProperty.call(r.metadata, predicate))
        diagnostics.push({
          code: "wrong-source-class",
          path: r.path,
          predicate,
          message: "Expected " + name,
        });
      continue;
    }
    if (!r.uid) {
      diagnostics.push({
        code: "invalid-uid",
        path: r.path,
        message: "Expected one descriptor UUID",
      });
      continue;
    }
    const matches = snapshot.byUid.get(r.uid)!;
    if (matches.length > 1) {
      diagnostics.push({
        code: "duplicate-uid",
        path: r.path,
        message: "Duplicate UID " + r.uid,
        candidates: matches.map(asRef),
      });
      continue;
    }
    nodes.set(r.uid, asRef(r));
    sources.push(r);
  }
  if (!nodes.size)
    diagnostics.push({
      code: "empty-level",
      message: "No usable " + name + " descriptors",
    });
  let edgeCount = 0;
  for (const source of sources) {
    const targets = new Set<string>();
    for (const raw of list(source.metadata[predicate])) {
      const ref = reference(raw);
      const matches = ref ? snapshot.resolve(ref) : [];
      const target = matches[0];
      if (matches.length === 1 && nodes.has(target.uid)) {
        targets.add(target.uid);
        continue;
      }
      const code = !ref
        ? "invalid-reference"
        : !matches.length
          ? "unresolved"
          : matches.length > 1
            ? "ambiguous"
            : "invalid-target";
      diagnostics.push({
        code,
        path: source.path,
        predicate,
        ref: typeof raw === "string" ? raw : "<invalid value>",
        message: "Expected one valid " + name + " target",
        candidates: matches.map(asRef),
      });
    }
    adjacency.set(source.uid, targets);
    edgeCount += targets.size;
  }
  diagnostics.sort((a, b) => {
    for (const field of ["path", "code", "ref"] as const) {
      const x = a[field] ?? "",
        y = b[field] ?? "";
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  });
  const components = detectCyclicComponents({ nodes, adjacency });
  const verdict = diagnostics.length
    ? "BROKEN"
    : components.length
      ? "FAIL"
      : "OK";
  return {
    level,
    predicate,
    verdict,
    nodeCount: nodes.size,
    edgeCount,
    components,
    diagnostics,
  };
}

export async function scanCycles(
  vaultPath: string,
  selection: Level | "all" = "all",
  adapter: AuditReader = auditReader(vaultPath),
) {
  const snapshot = await load(adapter);
  const results = levels
    .filter((l) => selection === "all" || selection === l)
    .map((l) => analyze(snapshot, l));
  const diagnostics = snapshot.diagnostics;
  const verdict =
    diagnostics.length || results.some((r) => r.verdict === "BROKEN")
      ? "BROKEN"
      : results.some((r) => r.verdict === "FAIL")
        ? "FAIL"
        : "OK";
  return {
    schemaVersion: 1,
    vaultPath,
    verdict,
    clean: verdict === "OK",
    levels: results,
    diagnostics,
  };
}
