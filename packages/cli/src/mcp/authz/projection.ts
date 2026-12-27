/** Materialize only approved, bounded A1 shapes, never copy raw source files.
 * Actual CLI reads the resulting isolated dataset, not the full source.
 */
import { dirname, join } from "path";
import { mkdirSync, writeFileSync } from "fs";
import * as yaml from "js-yaml";
import {
  ExoQLParser,
  validateExoQLAllowlist,
  createLayoutFromFrontmatter,
  createLayoutBlockFromFrontmatter,
  assembleLayoutBlocks,
} from "@kitelev/exocortex-core";
import { assertReadOnlyQuery } from "../../commands/query-read-only.js";
import {
  asset,
  compilePolicy,
  digestPolicyRecords,
  ref,
  regularBytes,
  refused,
  sha256,
  uid,
  type Target,
} from "./policy.js";
import {
  folderOf,
  readSourceManifest,
  type ReadRealmConfig,
  type PrincipalBinding,
} from "./config.js";

const CLASSES = {
  ems__Task: "1b20a8f0-d745-4e93-91db-4531b3df120e",
  exo__Layout: "08d00289-a5c8-4df1-8885-40a00a014004",
  query__TableBlock: "0e865363-da38-480c-824f-e59aabec3514",
  query__NamedQuery: "54e4c6f9-ffc4-4309-85e5-560896d69b0d",
} as const;
type Kind = keyof typeof CLASSES;
const INTROSPECTION = new Set([
  "5ba1031d-2c6e-4528-ab81-fb768d8e061a",
  "efb7bb79-6378-44b0-b1ca-9a27e3eeb684",
  "b6aa1da9-96b9-4066-99a9-f81cc8b316aa",
]);
const MAX_TOTAL = 32 * 1024 * 1024;
const MAX_FILE = 512 * 1024;
const PLAIN = /[\[\]<>\/\\\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
function plain(value: unknown, limit: number): string | null {
  return typeof value === "string" &&
    value.length <= limit &&
    !PLAIN.test(value) &&
    !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(value)
    ? value
    : null;
}
function classify(raw: unknown): Kind | null {
  const vs = Array.isArray(raw) ? raw : [raw];
  if (vs.length !== 1 || typeof vs[0] !== "string") return null;
  const target = /^\[\[([^|\]#]+)(?:\|[^\]]+)?\]\]$/.exec(vs[0])?.[1];
  for (const [name, id] of Object.entries(CLASSES))
    if (target === name || target === id) return name as Kind;
  return null;
}
function safeQuery(
  body: string,
  id: string,
): { text: string; form: string } | null {
  const match = /^\s*```sparql\s*\n([\s\S]+?)\n```\s*$/.exec(
    body.replace(/\r\n|\r/g, "\n"),
  );
  // Existing public query assets may have surrounding explanatory prose. A1
  // only accepts an explicitly reviewed query-only snapshot shape, no prose.
  if (
    !match ||
    match[1].length > 16_384 ||
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(
      match[1],
    )
  )
    return null;
  const original = match[1];
  let parseText = original;
  if (INTROSPECTION.has(id))
    parseText = original.replace(/\$className\b/g, '"synthetic"');
  if (/\$[A-Za-z_]/.test(parseText)) return null;
  try {
    const ast = new ExoQLParser().parse(parseText);
    validateExoQLAllowlist(ast);
    assertReadOnlyQuery(ast);
    const form = String((ast as { queryType?: unknown }).queryType);
    return { text: "```sparql\n" + original + "\n```\n", form };
  } catch {
    return null;
  }
}

interface Entry {
  path: string;
  target: Target;
  kind: Kind;
  raw: Buffer;
  m: Record<string, unknown>;
  body: string;
  queryForm?: string;
  bodyAllowed: boolean;
}
export interface ReadView {
  uid: string;
  revision: string;
  active: boolean;
  block: {
    uid: string;
    kind: "query-table";
    title: string;
    query: string;
    limit: number;
  };
}
export interface Projection {
  bodyPaths: ReadonlySet<string>;
  queryUids: ReadonlySet<string>;
  view?: ReadView;
  policyRevision: string;
  sourceRevision: string;
}
export interface ProfileBoundary {
  effective: ReadonlySet<string>;
  folderMap: ReadonlyMap<string, string>;
}

/** All source paths remain server-private. The realm-local path is stable
 * from the globally unique UID and never embeds private folders/other UIDs. */
export function projectedPath(id: string): string {
  return "assetspaces/authorized/projection/" + uid(id) + ".md";
}

function* verifiedSourceFiles(
  source: string,
  config: ReadRealmConfig,
  boundary: ProfileBoundary,
) {
  let total = 0;
  for (const file of readSourceManifest(config)) {
    if (
      !boundary.effective.has(file.space) ||
      boundary.folderMap.get(folderOf(file.path)) !== file.space
    )
      return refused();
    const raw = regularBytes(join(source, file.path), MAX_FILE, false);
    total += raw.length;
    if (total > MAX_TOTAL || sha256(raw) !== file.sha256) return refused();
    yield { file, raw };
  }
}
export function verifySourceSnapshot(
  source: string,
  config: ReadRealmConfig,
  boundary: ProfileBoundary,
): void {
  for (const _ of verifiedSourceFiles(source, config, boundary)) {
    /* verify each pinned file; no projection or output */
  }
}
export function boundaryRevision(boundary: ProfileBoundary): string {
  return sha256(
    JSON.stringify([
      [...boundary.effective].sort(),
      [...boundary.folderMap].sort(([a], [b]) => a.localeCompare(b)),
    ]),
  );
}

export function prepareAuthorizedProjection(
  source: string,
  destination: string,
  config: ReadRealmConfig,
  binding: PrincipalBinding,
  boundary: ProfileBoundary,
): Projection {
  const policy = compilePolicy(
    config.policyDir,
    config.policyDigest,
    config.realm,
  );
  const entries = new Map<string, Entry>();
  for (const { file, raw } of verifiedSourceFiles(source, config, boundary)) {
    const { m, body } = asset(raw);
    const id = uid(m.exo__Asset_uid);
    if (!file.path.endsWith("/" + id + ".md")) return refused();
    const kind = classify(m.exo__Instance_class);
    if (!kind) continue; // unsupported source never enters the dataset
    const target = { uid: id, space: file.space, classUid: CLASSES[kind] };
    // The dataset is safe for both direct reads and arbitrary queries; the
    // conservative intersection excludes any asset not granted both.
    if (
      !policy.decide(binding.uid, "ReadMetadata", target) ||
      !policy.decide(binding.uid, "Query", target)
    )
      continue;
    if (entries.has(id)) return refused();
    const label = plain(m.exo__Asset_label, 200);
    if (label === null || label.trim() === "") continue;
    const out: Record<string, unknown> = {
      exo__Asset_uid: id,
      exo__Asset_label: label,
      exo__Instance_class: ["[[" + kind + "]]"],
    };
    let safeBody = "";
    let bodyAllowed = policy.decide(binding.uid, "ReadBody", target);
    let queryForm: string | undefined;
    if (kind === "ems__Task") {
      // Only typed safe metadata in A1. Unknown properties (including links)
      // are not copied. Body plain-text permission is separate; unclassified
      // markup/links/UUIDs are not copied or returned as a false empty body.
      if (bodyAllowed) {
        const b = plain(body, 16_384);
        if (b === null) bodyAllowed = false;
        else safeBody = b;
      }
    } else if (kind === "exo__Layout") {
      if (classify(m.exo__Layout_targetClass) !== "ems__Task") continue;
      out.exo__Layout_targetClass = "[[ems__Task]]";
      if (
        typeof m.exo__Layout_priority === "number" &&
        Number.isFinite(m.exo__Layout_priority)
      )
        out.exo__Layout_priority = m.exo__Layout_priority;
      bodyAllowed = false;
    } else if (kind === "query__TableBlock") {
      try {
        out.exo__LayoutBlock_layout =
          "[[" + ref(m.exo__LayoutBlock_layout) + "]]";
        out.query__TableBlock_query =
          "[[" + ref(m.query__TableBlock_query) + "]]";
      } catch {
        continue;
      }
      if (Number.isSafeInteger(m.exo__LayoutBlock_order))
        out.exo__LayoutBlock_order = m.exo__LayoutBlock_order;
      if (m.exo__LayoutBlock_visible === false)
        out.exo__LayoutBlock_visible = false;
      const title = plain(m.exo__LayoutBlock_title, 120);
      if (title !== null) out.exo__LayoutBlock_title = title;
      if (
        Number.isSafeInteger(m.query__TableBlock_limit) &&
        Number(m.query__TableBlock_limit) > 0
      )
        out.query__TableBlock_limit = Math.min(
          100,
          Number(m.query__TableBlock_limit),
        );
      bodyAllowed = false;
    } else {
      if (
        !bodyAllowed ||
        !policy.decide(binding.uid, "ExecuteNamedQuery", target)
      )
        continue;
      const checked = safeQuery(body, id);
      if (!checked) continue;
      safeBody = checked.text;
      queryForm = checked.form;
    }
    entries.set(id, {
      path: projectedPath(id),
      target,
      kind,
      raw,
      m: out,
      body: safeBody,
      bodyAllowed,
      queryForm,
    });
  }
  // No block link to an excluded query/layout is copied into a visible graph.
  for (const [id, e] of entries) {
    if (e.kind !== "query__TableBlock") continue;
    const layout = entries.get(ref(e.m.exo__LayoutBlock_layout));
    const query = entries.get(ref(e.m.query__TableBlock_query));
    if (
      layout?.kind !== "exo__Layout" ||
      query?.kind !== "query__NamedQuery" ||
      query.queryForm !== "SELECT"
    )
      entries.delete(id);
  }
  let view: ReadView | undefined;
  if (binding.view) {
    const l = entries.get(binding.view.uid);
    const blocks = [...entries.values()].filter(
      (e) =>
        e.kind === "query__TableBlock" &&
        ref(e.m.exo__LayoutBlock_layout) === binding.view?.uid,
    );
    if (l?.kind === "exo__Layout" && blocks.length === 1) {
      const b = blocks[0];
      const q = entries.get(ref(b.m.query__TableBlock_query));
      const layout = createLayoutFromFrontmatter(l.m, { sourcePath: l.path });
      const block = createLayoutBlockFromFrontmatter(b.m, {
        sourcePath: b.path,
      });
      if (
        q &&
        layout &&
        block?.kind === "query-table" &&
        block.visible !== false &&
        assembleLayoutBlocks([layout], [block])[0]?.blocks[0] === block.uid
      ) {
        const revision = digestPolicyRecords(
          new Map([l, b, q].map((x) => [x.target.uid + ".md", x.raw])),
        );
        if (revision === binding.view.revision)
          view = {
            uid: layout.uid,
            revision,
            active: binding.view.active,
            block: {
              uid: block.uid,
              kind: "query-table",
              title: block.title,
              query: block.query,
              limit: Math.min(100, block.limit),
            },
          };
      }
    }
  }
  const bodyPaths = new Set<string>(),
    queryUids = new Set<string>();
  for (const e of entries.values()) {
    const file = join(destination, e.path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(
      file,
      "---\n" +
        yaml.dump(e.m, { noRefs: true, lineWidth: -1 }) +
        "---\n" +
        e.body,
      { flag: "wx", mode: 0o600 },
    );
    if (e.bodyAllowed) bodyPaths.add(e.path);
    if (e.kind === "query__NamedQuery") queryUids.add(e.target.uid);
  }
  return {
    bodyPaths,
    queryUids,
    view,
    policyRevision: config.policyDigest,
    sourceRevision: config.sourceDigest,
  };
}
