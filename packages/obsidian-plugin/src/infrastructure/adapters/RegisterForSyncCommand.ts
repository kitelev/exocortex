/**
 * RegisterForSyncCommand — «Exocortex: Register for sync» palette logic (Issue
 * #3707).
 *
 * A knowledge pack added via «Add a knowledge pack» (tarball mount, RFC 0005
 * Phase 1) materialises at `assetspaces/<owner>/<repo>` but carries NO
 * `exo__AssetSpace` descriptor of its own, so ExoSync's class-based discovery
 * ({@link collectSyncRepoSpecs}) never enumerates it into the materialised sync
 * set — the user's edits in it silently do not sync (surfaced only as a
 * `mountedNotDeclared` notice, FINDING-3). This command closes that gap: it
 * writes a UID-named `exo__AssetSpace` descriptor INTO the pack
 * ({@link buildAssetSpaceDescriptor}) so discovery starts tracking it. The
 * descriptor is anchored to the pack's own ontology and written into that
 * ontology's folder ({@link selectPackAnchorOntology}); a pack without a single
 * eligible ontology gets the SELF-anchor at the pack root, and the notice says
 * the schema check will flag it (ems__Bug fef098dc, req f3465725).
 *
 * Pure logic — does NOT import Obsidian's Modal / Plugin / vault runtime.
 * Everything platform-specific (pack enumeration, the descriptor write, the
 * ownership probe, the picker / URL prompt modals) is injected via
 * {@link RegisterForSyncDeps} so the class is fully unit-testable with fakes.
 * Real wiring lives in `ExocortexPlugin`.
 *
 * Desktop↔Mobile Command Parity (CLAUDE.md invariant): the descriptor write is a
 * single `vault.adapter.write` (injected) — NO Node `fs` / git — so the command
 * registers UNCONDITIONALLY on both platforms; the same code path runs on iOS.
 */

import {
  GITHUB_HOST,
  buildAssetSpaceDescriptor,
  deriveAssetSpaceNamespace,
  deriveUrl,
  readPackOntologyCandidate,
  selectPackAnchorOntology,
  type PackAnchorChoice,
  type PackOntologyCandidate,
  type YamlCodec,
} from "@kitelev/exocortex-core";

import type { SyncHostBinding } from "./SyncHostBinding";

/** A refusal the command shows as is — not a failure to inspect the packs. */
export class RegisterForSyncRefusal extends Error {}

/**
 * The packs «Register for sync» may register from a collected sync set. The
 * command writes a descriptor with a GitHub source and probes push access with
 * the GitHub PAT, so on a vault bound to another host it refuses BEFORE any
 * request and any write (RFC abf58840 Ф5, req de7e45bc Non-goals: a GitLab pack
 * is connected by the CLI). Without this the command reached the GitHub API
 * with the GitHub PAT on a GitLab-bound vault and wrote a descriptor that then
 * put the set on two hosts — every later sync refused (review of #4720).
 */
export function registrablePacks(collection: {
  binding: SyncHostBinding;
  mountedNotDeclared: string[];
}): string[] {
  if (collection.binding.platform !== "github") {
    throw new RegisterForSyncRefusal(
      `this vault syncs with ${collection.binding.host}, and the plugin registers only ${GITHUB_HOST} packs — connect a GitLab pack with the CLI (assetspace-add --platform gitlab)`,
    );
  }
  return collection.mountedNotDeclared;
}

/** The slice of Obsidian's `App` {@link collectPackOntologies} reads. */
export interface PackOntologySource<F extends { path: string }> {
  vault: { getMarkdownFiles: () => F[] };
  metadataCache: {
    getFileCache: (file: F) => { frontmatter?: Record<string, unknown> } | null;
  };
}

/**
 * The ontologies inside a mounted pack (`<mountPath>/**`), read from the
 * metadata cache — the candidate anchors for the pack's descriptor.
 */
export function collectPackOntologies<F extends { path: string }>(
  app: PackOntologySource<F>,
  mountPath: string,
): PackOntologyCandidate[] {
  const prefix = `${mountPath.replace(/\/+$/, "")}/`;
  const out: PackOntologyCandidate[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    if (!file.path.startsWith(prefix)) continue;
    const candidate = readPackOntologyCandidate(
      app.metadataCache.getFileCache(file)?.frontmatter,
      file.path,
    );
    if (candidate !== null) out.push(candidate);
  }
  return out;
}

/** Why the descriptor fell back to the SELF-anchor at the pack root. */
export type SelfAnchorCause =
  | Exclude<PackAnchorChoice, { kind: "anchor" }>
  | { kind: "unreadable" };

const SELF_ANCHORED =
  "so the descriptor is anchored to itself at the pack root, and schema validation will flag it";

/**
 * The sentence appended to the «Registered …» notice on the SELF-anchor
 * fallback — it names the cause, so the user knows what would let a later
 * registration anchor to an ontology (review of #4727).
 */
export function selfAnchorNotice(
  cause: SelfAnchorCause,
  mountPath: string,
  namespace: string,
): string {
  switch (cause.kind) {
    case "none":
      return `The pack has no ontology of its own, ${SELF_ANCHORED} until the pack has one.`;
    case "excluded":
      return `Every ontology in the pack declares an exo__Ontology_admits list without exo__AssetSpace, ${SELF_ANCHORED}.`;
    case "ambiguous":
      return `The pack has ${cause.eligible} ontologies the descriptor could be anchored to and no single one in ${mountPath}/${namespace}, ${SELF_ANCHORED}.`;
    case "unreadable":
      return `The pack's ontologies could not be read, ${SELF_ANCHORED}.`;
  }
}

/** Resolved ownership of a pack — drives the honest pull-only-vs-push notice. */
export type PackOwnership = "owned" | "read-only" | "unknown";

export interface RegisterForSyncDeps {
  /**
   * The collected sync set (`collectSyncRepoSpecs(app)`): its host binding and
   * the mount folders (`assetspaces/<owner>/<repo>`) present on disk but
   * carrying NO `exo__AssetSpace` descriptor. The command itself refuses a
   * binding other than github.com ({@link registrablePacks}) — the binding is
   * required here, so the wiring cannot skip the refusal (review of #4720).
   */
  collectMountedPacks: () => Promise<{
    binding: SyncHostBinding;
    mountedNotDeclared: string[];
  }>;
  /**
   * Pick a pack when several are unregistered. Resolves the chosen mount path,
   * or `null` if the user cancelled. Unused when exactly one pack is registrable.
   */
  pickPack?: (mountPaths: string[]) => Promise<string | null>;
  /**
   * Probe the GitHub PAT's push access for the pack's repo: `true` = owned
   * (round-trip pull+push), `false` = read-only / foreign (pull-only), `null` =
   * unknown (no token / probe failed). Best-effort — never throws into the flow.
   */
  probeOwnership?: (sourceUrl: string) => Promise<boolean | null>;
  /**
   * The ontologies inside the pack (`collectPackOntologies`) — the candidate
   * anchors for its descriptor. Omitted / throwing ⇒ no candidates ⇒ the
   * SELF-anchor fallback at the pack root.
   */
  listPackOntologies?: (mountPath: string) => Promise<PackOntologyCandidate[]>;
  /** True when the pack already has an `exo__AssetSpace` descriptor (double-register guard). */
  hasDescriptor?: (mountPath: string) => Promise<boolean>;
  /** Fresh UUID for the descriptor asset (platform RNG). */
  newUid: () => string;
  /** Current ISO-8601 timestamp. */
  now: () => string;
  /** YAML codec used to serialise the descriptor frontmatter (same one the engine uses). */
  codec: YamlCodec;
  /**
   * Write `<folder>/<fileName>` with `content` (production:
   * `vault.adapter.write`). `folder` is the anchor ontology's folder inside the
   * pack, or the pack root on the SELF-anchor fallback.
   */
  writeDescriptor: (
    folder: string,
    fileName: string,
    content: string,
  ) => Promise<void>;
  /** User-facing Notice. */
  notify: (message: string) => void;
  /** Optional incremental reindex after the write so the pack appears immediately (best-effort). */
  onMaterialized?: () => Promise<void>;
}

export class RegisterForSyncCommand {
  private readonly d: RegisterForSyncDeps;

  constructor(deps: RegisterForSyncDeps) {
    this.d = deps;
  }

  /** `Exocortex: Register for sync`. */
  async invoke(): Promise<void> {
    let packs: string[];
    try {
      packs = registrablePacks(await this.d.collectMountedPacks());
    } catch (e) {
      this.d.notify(
        e instanceof RegisterForSyncRefusal
          ? `Register for sync: ${e.message}`
          : `Register for sync: could not inspect mounted packs — ${msg(e)}`,
      );
      return;
    }
    if (packs.length === 0) {
      this.d.notify(
        "Register for sync: every mounted knowledge pack is already registered for sync — nothing to do.",
      );
      return;
    }

    // Pick the pack: one → use it; many → the injected picker (null = cancel).
    let mountPath: string;
    if (packs.length === 1) {
      mountPath = packs[0];
    } else if (this.d.pickPack !== undefined) {
      const chosen = await this.d.pickPack(packs);
      if (chosen === null) return; // user cancelled
      mountPath = chosen;
    } else {
      this.d.notify(
        `Register for sync: ${packs.length} unregistered packs found but no picker is available.`,
      );
      return;
    }

    // Double-register guard — if a descriptor already exists, do nothing.
    if (this.d.hasDescriptor !== undefined) {
      try {
        if (await this.d.hasDescriptor(mountPath)) {
          this.d.notify(
            `Register for sync: ${mountPath} already has a descriptor — it should already sync.`,
          );
          return;
        }
      } catch {
        // Probe failure → fall through and let the write proceed (best-effort).
      }
    }

    // Resolve the source URL by reversing the canonical Maven mount path
    // (`assetspaces/<owner>/<repo>` → `https://github.com/<owner>/<repo>`). Every
    // pack from «Add a knowledge pack» (#3538) mounts at this two-level path, and
    // the registrable set (`mountedNotDeclared`) is enumerated from those folders,
    // so `deriveUrl` succeeds for every real pack. A non-derivable path (a
    // non-canonical / flat folder) is refused HONESTLY rather than registered with
    // a URL whose derived `localPath` would not match the folder on disk — that
    // descriptor would never be discovered, so a "registered" notice would be a
    // false success.
    const sourceUrl = deriveUrl(mountPath);
    if (sourceUrl === null) {
      this.d.notify(
        `Register for sync: ${mountPath} is not a canonical assetspaces/<owner>/<repo> mount, so its GitHub source cannot be determined — cannot register.`,
      );
      return;
    }

    // Anchor: the pack's own ontology (ems__Bug fef098dc). No single eligible
    // ontology ⇒ SELF-anchor at the pack root, named in the notice below.
    let anchor: PackOntologyCandidate | null = null;
    let cause: SelfAnchorCause = { kind: "unreadable" };
    const namespace = deriveAssetSpaceNamespace(sourceUrl);
    if (this.d.listPackOntologies !== undefined && namespace !== null) {
      try {
        const choice = selectPackAnchorOntology(
          await this.d.listPackOntologies(mountPath),
          mountPath,
          namespace,
        );
        if (choice.kind === "anchor") anchor = choice.ontology;
        else cause = choice;
      } catch {
        // best-effort: an unreadable pack falls back, not fails
        cause = { kind: "unreadable" };
      }
    }

    // Build the descriptor (pure). null ⇒ source is not a plain GitHub URL.
    const uid = this.d.newUid();
    const descriptor = buildAssetSpaceDescriptor({
      uid,
      sourceUrl,
      createdAt: this.d.now(),
      ...(anchor !== null ? { anchorOntologyUid: anchor.uid } : {}),
    });
    if (descriptor === null) {
      this.d.notify(
        `Register for sync: ${sourceUrl} is not a plain https://github.com/<owner>/<repo> URL — cannot register.`,
      );
      return;
    }

    // Ownership probe (best-effort) — decides the honest push-vs-pull-only notice.
    let ownership: PackOwnership = "unknown";
    if (this.d.probeOwnership !== undefined) {
      try {
        const push = await this.d.probeOwnership(sourceUrl);
        ownership =
          push === true ? "owned" : push === false ? "read-only" : "unknown";
      } catch {
        ownership = "unknown";
      }
    }

    // Write the descriptor into the anchor ontology's folder (co-location), or
    // the pack root on the SELF-anchor fallback (vault.adapter — cross-platform).
    const folder = anchor !== null ? anchor.folder : mountPath;
    const content = `---\n${this.d.codec.stringify(descriptor.frontmatter)}---\n\n${descriptor.body}\n`;
    try {
      await this.d.writeDescriptor(folder, descriptor.fileName, content);
    } catch (e) {
      this.d.notify(
        `Register for sync: could not write the descriptor into ${folder} (folder not writable?) — ${msg(e)}`,
      );
      return;
    }

    // Incremental reindex so the pack appears in the sync set immediately (the
    // «won't sync» state clears). Best-effort.
    await this.runOnMaterialized();

    const label = descriptor.frontmatter["exo__Asset_label"];
    const name = typeof label === "string" ? label : mountPath;
    const base =
      anchor !== null
        ? `Registered ${name} for sync.`
        : `Registered ${name} for sync. ${selfAnchorNotice(cause, mountPath, namespace ?? "")}`;
    switch (ownership) {
      case "owned":
        this.d.notify(`${base} Your edits in it will now pull AND push.`);
        break;
      case "read-only":
        this.d.notify(
          `${base} You don't have write access to this pack — it is registered pull-only: your edits won't push, and the registration won't round-trip to a fresh device.`,
        );
        break;
      case "unknown":
        this.d.notify(
          `${base} Set a GitHub token in settings to enable push — without write access, edits are pull-only.`,
        );
        break;
    }
  }

  private async runOnMaterialized(): Promise<void> {
    if (this.d.onMaterialized === undefined) return;
    try {
      await this.d.onMaterialized();
    } catch {
      // Best-effort re-index; a failure must not surface as a registration error.
    }
  }
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
