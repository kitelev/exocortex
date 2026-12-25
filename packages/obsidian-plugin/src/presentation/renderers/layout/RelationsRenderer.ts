import { TFile, Keymap } from "obsidian";
import React from "react";
import { ReactRenderer } from '@plugin/presentation/utils/ReactRenderer';
import {
  MetadataHelpers,
  IVaultAdapter,
  IFile,
  ITripleStore,
  IRI,
  collectAssetRelations,
  getReifiedRelationsGated as coreGetReifiedRelationsGated,
  isHiddenInDefaultView,
  type AssetRelationsPort,
  type CollectedRelation,
  type ReifiedRelation,
  type ReifiedRelationsSource,
} from "@kitelev/exocortex-core";
import { AssetRelationsTableWithToggle } from '@plugin/presentation/components/AssetRelationsTable';
import { BacklinksCacheManager } from '@plugin/adapters/caching/BacklinksCacheManager';
import { ExocortexSettings } from '@plugin/domain/settings/ExocortexSettings';
import { AssetMetadataService } from "./helpers/AssetMetadataService";
import { AssetRelation } from "./types";
import { BlockerHelpers } from '@plugin/presentation/utils/BlockerHelpers';
import { DisplayNameResolver } from '@plugin/domain/display-name/DisplayNameResolver';
import { DEFAULT_DISPLAY_NAME_SETTINGS } from '@plugin/domain/settings/ExocortexSettings';
import { ObsidianApp, ExocortexPluginInterface, MetadataRecord } from '@plugin/types';

/**
 * RFC 40ac205a phase 1 (req 48009c63-78fa-402b-80f2-c7782b4994ee) — collecting an
 * asset's relations moved to the core (`collectAssetRelations`); the predicate
 * rules it applies are re-exported here under their old names.
 */
export { isNonRelationPredicate, predicateIriToKey } from "@kitelev/exocortex-core";

export interface UniversalLayoutConfig {
  sortBy?: string;
  sortOrder?: "asc" | "desc";
  showProperties?: string[];
}

/**
 * F11 — user-facing copy for the Asset Relations empty-state.
 *
 * Shown (in place of silently omitting the whole section) when an asset has
 * zero relations, so a first-run user who just created their first
 * Area/Project/Task sees that the feature exists rather than a missing block.
 * Mirrors the intent of the cold-start COMMANDS skeleton (RFC 0002 §3.8 P13),
 * but this is a *settled* state — not a transient indexing placeholder.
 */
export const RELATIONS_EMPTY_TEXT = "No related assets yet";

/**
 * PDD `4d7decb9` — user-facing copy for the empty-state «+ Add relation»
 * affordance.
 *
 * Shown inside the Relations empty-state (a zero-relations / first-run asset)
 * when the renderer knows the asset (`currentFile`). The block-level
 * «✎ Edit relations» affordance (PDD `dccff87b`) only renders in the ≥1-relation
 * branch, so on a zero-relations asset the FIRST relation was reachable only via
 * Cmd+P — a discoverability gap for the exact new-user empty-state. This
 * affordance closes it, opening the SAME relations editor as the ≥1-branch and
 * Cmd+P (single source of truth: {@link RelationsRenderer.openRelationsEditor}).
 */
export const RELATIONS_EMPTY_ADD_TEXT = "+ Add relation";

/**
 * RFC 40ac205a phase 1 (req 48009c63) — the empty-state text below a
 * coexisting Layout whose blocks cover every related asset: the section stays
 * (with its «+ Add relation»), and it does not claim there are none. «Cover»,
 * not «show»: a block also takes the rows it hides (archived, a hidden status)
 * or cuts by its limit, and a query block its groups even when the query
 * fails — so the text says only that nothing else is related.
 */
export const RELATIONS_ALL_SHOWN_TEXT = "No other related assets";

/**
 * Legacy hardcoded fallback map for `groupSpecificProperties`.
 *
 * Captures the exact behaviour shipped pre-RFC be70f741 so that existing
 * snapshot tests on `AssetRelationsTable*.snap` stay green when the resolver
 * is disabled, absent, or returns `null` for a known key.
 *
 * Keep byte-identical to the pre-integration literal.
 */
export const LEGACY_HARDCODED_GROUP_SPECIFIC_PROPERTIES: Readonly<
  Record<string, readonly string[]>
> = Object.freeze({
  ems__Effort_parent: Object.freeze(["ems__Effort_status"]),
  ems__Effort_area: Object.freeze(["ems__Effort_status"]),
});

export class RelationsRenderer {
  constructor(
    private app: ObsidianApp,
    private settings: ExocortexSettings,
    private reactRenderer: ReactRenderer,
    private backlinksCacheManager: BacklinksCacheManager,
    private metadataService: AssetMetadataService,
    private plugin: ExocortexPluginInterface,
    private refresh: () => Promise<void>,
    private vaultAdapter: IVaultAdapter,
    // RFC `93a0b2ee` Task 1.2 — reified-relation read-path dependencies, all
    // OPTIONAL so existing callers (and back-compat) behave exactly as before
    // when absent (reified sourcing is simply skipped). Wired in production at
    // `UniversalLayoutRenderer.initializeRenderers()` from the live triple store,
    // the `SPARQLApi.isReady` probe, and the lazy loader's `notePathToIRI`.
    /** Live triple store the reified `exo__Statement` instances are queried from. */
    private store?: ITripleStore,
    /**
     * Cold-start readiness probe (`() => sparql.isReady()`). The reified query is
     * GATED on this so a partially-indexed store never yields an UNDER-count of
     * reified relations (RFC R4 / pattern #3587): while it returns false the
     * reified fetch yields `[]`, and the post-refresh `autoRenderLayout()`
     * re-render (self-heal) surfaces them once indexing settles. Omit → assume
     * ready (back-compat: no gate).
     */
    private isStoreReady?: () => boolean,
    /**
     * The indexer's `notePathToIRI` (same `subjectIriPrefix`) — reused so the
     * reified query keys an asset by the EXACT IRI form the converter emitted
     * (R5 dual-IRI). Injected (not hand-rolled) so a mounted / prefix-labeled
     * subject resolves instead of silently matching nothing.
     */
    private notePathToIRI?: (path: string) => IRI,
  ) {}

  /**
   * Fetch the asset's reified relations from its `exo__Statement` instances —
   * GATED on store readiness and FILTERED to genuine relation predicates
   * (RFC `93a0b2ee` §C1, Task 1.2). This is the cold-start-safe, whitelisted
   * wrapper over the pure {@link getReifiedRelations} helper (Task 1.1). The
   * integration of these into the unified relation list (dedup vs inline +
   * provenance tagging) is Task 1.3 — this method has no caller in
   * `getAssetRelations` yet.
   *
   * Returns `[]` (a no-op, never a partial set) when:
   *  - the triple store or `notePathToIRI` dependency is absent (back-compat);
   *  - the store is not ready (`isStoreReady?.() === false`) — the cold-start
   *    gate that prevents an UNDER-count; the next post-refresh re-render fills
   *    them in (self-heal).
   *
   * Otherwise it queries the helper and drops any reified relation whose
   * `_predicate` is a non-relation system/plumbing predicate
   * ({@link isNonRelationPredicate}).
   *
   * @param file - The asset whose reified relations to fetch.
   * @returns the filtered reified relations; `[]` when gated off or none exist.
   */
  async getReifiedRelationsGated(file: TFile): Promise<ReifiedRelation[]> {
    return coreGetReifiedRelationsGated(
      { path: file.path, basename: file.basename },
      this.relationsPort(file),
      this.reifiedSource(),
    );
  }

  /**
   * The vault behind the core's relation rules: Obsidian's backlinks cache,
   * frontmatter through the vault adapter, labels through
   * {@link AssetMetadataService}. The open asset's own frontmatter is read from
   * its `TFile`, as before the move.
   */
  private relationsPort(target: TFile): AssetRelationsPort {
    const fileAt = (path: string): IFile | null => {
      if (path === target.path) return target as unknown as IFile;
      const f = this.vaultAdapter.getAbstractFileByPath(path);
      return f ? (f as IFile) : null;
    };
    return {
      backlinks: (path) => this.backlinksCacheManager.getBacklinks(path),
      file: (path) => {
        const f = fileAt(path);
        if (!f) return null;
        return { ctime: f.stat?.ctime, mtime: f.stat?.mtime, basename: f.basename };
      },
      frontmatter: (path) => {
        const f = fileAt(path);
        return f ? (this.vaultAdapter.getFrontmatter(f) as Record<string, unknown> | null) : null;
      },
      label: (path) => this.metadataService.getAssetLabel(path),
      isBlocked: (metadata) => BlockerHelpers.isEffortBlocked(this.app, metadata),
    };
  }

  /** The reified-relation source, or `undefined` when a dependency is absent. */
  private reifiedSource(): ReifiedRelationsSource | undefined {
    if (!this.store || !this.notePathToIRI) return undefined;
    return {
      store: this.store,
      notePathToIRI: this.notePathToIRI,
      isReady: this.isStoreReady,
    };
  }

  /**
   * A core relation as the plugin's tables take it: the file handle, the
   * blocked flag (it reads Obsidian), and `isHidden` — archived, Trashed or
   * Cancelled — which the relations table's «show» toggle reveals.
   */
  private toAssetRelation(c: CollectedRelation): AssetRelation {
    return {
      file: { path: c.path, basename: c.basename },
      path: c.path,
      title: c.title,
      metadata: c.metadata as MetadataRecord,
      propertyName: c.propertyName,
      isBodyLink: c.isBodyLink,
      isArchived: c.isArchived,
      ...(isHiddenInDefaultView(c, this.resolveUid) ? { isHidden: true } : {}),
      isBlocked: c.isBlocked ?? false,
      created: c.created,
      modified: c.modified,
      provenance: c.provenance,
      ...(c.statementPath !== undefined ? { statementPath: c.statementPath } : {}),
      ...(c.assetSpace !== undefined ? { assetSpace: c.assetSpace } : {}),
    };
  }

  /** UUID → label of its asset through metadataCache (status / class / property). */
  private readonly resolveUid = (uuid: string): string | null =>
    this.metadataService.getAssetLabel(uuid);

  /**
   * Compose the `groupSpecificProperties` map consumed by
   * `AssetRelationsTable` — the legacy hardcoded per-group column overrides.
   *
   * @returns fresh plain object; never the LEGACY_HARDCODED constant itself.
   */
  buildGroupSpecificProperties(): Record<string, string[]> {
    const legacy: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(LEGACY_HARDCODED_GROUP_SPECIFIC_PROPERTIES)) {
      legacy[key] = [...value];
    }
    return legacy;
  }

  /**
   * req `3f65eb4a` — build a {@link DisplayNameResolver} the SAME way the native-link
   * patches (BodyLinkPatch, InlineTitlePatch, …) and the DailyNote tasks table
   * (DailyTasksRenderer, req a577316f) do, so a relation-table task-link label is
   * produced by the homoiconic `exo__DisplayNameSpec` system — the status/class prefix
   * (🔄/✅/❌/👥) comes from vault data, not a hardcoded map. Degrades to a label-only
   * resolver when `printNameRuleService` / `displayNameSettings` are unavailable (e.g. a
   * unit-test mock) → the tables keep the plain-label fallback (no regression).
   */
  private createDisplayNameResolver(): DisplayNameResolver {
    const ruleService = this.plugin.printNameRuleService ?? null;
    const settings =
      this.plugin.settings?.displayNameSettings ?? DEFAULT_DISPLAY_NAME_SETTINGS;
    const metadataResolver = ruleService?.createMetadataResolver() ?? null;
    return new DisplayNameResolver(settings, ruleService, metadataResolver);
  }

  /**
   * req `3f65eb4a` — attach the homoiconic `displayName` to each relation, resolved
   * through the vault `exo__DisplayNameSpec` system (one resolver per call, carrying the
   * compiled vault specs). Mutates each `AssetRelation` in place: `displayName` is the
   * resolver output, or `undefined` when the resolver is unavailable / yields nothing —
   * in which case the tables fall back to the plain `exo__Asset_label` / title.
   *
   * The related asset's own `exo__Asset_label` is defaulted to the relation title (which
   * already resolves label→basename), so a labelless asset keeps its basename fallback
   * INSIDE the resolved prefix (mirrors DailyTasksRenderer). The resolver reads the
   * related asset's `exo__Instance_class` + status from `rel.metadata` to select and
   * evaluate its (possibly conditional) spec.
   */
  private applyHomoiconicDisplayNames(relations: AssetRelation[]): void {
    const resolver = this.createDisplayNameResolver();
    for (const rel of relations) {
      // Guard the label to a non-empty STRING (a non-string exo__Asset_label falls through
      // to the title) — byte-identical to the plain-label fallback in getRelationDisplayLabel.
      const rawLabel = rel.metadata?.exo__Asset_label;
      const label =
        (typeof rawLabel === "string" && rawLabel.trim() !== ""
          ? rawLabel
          : undefined) ??
        rel.title ??
        rel.file.basename;
      rel.displayName =
        resolver.resolve({
          metadata: { ...rel.metadata, exo__Asset_label: label },
          basename: rel.file.basename,
        }) ?? undefined;
    }
  }

  async getAssetRelations(
    file: TFile,
    config: UniversalLayoutConfig,
  ): Promise<AssetRelation[]> {
    // RFC 40ac205a phase 1 — the core collects the relations (inline backlinks,
    // reification plumbing suppressed, the reified merge with inline-wins); the
    // plugin adds what reads Obsidian (blocked flag, display names) and sorts.
    const collected = await collectAssetRelations(
      { path: file.path, basename: file.basename },
      this.relationsPort(file),
      this.reifiedSource(),
    );
    const relations = collected.map((c) => this.toAssetRelation(c));

    // req `3f65eb4a` — resolve each related asset's HOMOICONIC display name through
    // the vault `exo__DisplayNameSpec` system (the SAME stack as native links + the
    // DailyNote tasks table). Attaches `displayName` so the relation/children/query
    // table cell carries the status/class prefix (🔄 while Doing, …) from vault data,
    // consistently with those surfaces — replacing the plain `exo__Asset_label` text.
    // Single injection point: this list is the ONE source that feeds the Relations
    // block (AssetRelationsTable) AND the exo__Layout backlinks/children/query tables
    // (ExoLayoutRenderer → BacklinksTableBlockView). Null-safe: no printNameRuleService
    // or no matching spec → `displayName` stays undefined and the tables fall back to
    // the plain label (byte-identical to pre-3f65eb4a, no regression).
    this.applyHomoiconicDisplayNames(relations);

    if (config.sortBy) {
      const sortBy = config.sortBy;
      relations.sort((a, b) => {
        const aVal = MetadataHelpers.getPropertyValue(a, sortBy) as string | number;
        const bVal = MetadataHelpers.getPropertyValue(b, sortBy) as string | number;
        const order = config.sortOrder === "desc" ? -1 : 1;
        return aVal > bVal ? order : -order;
      });
    }

    return relations;
  }

  /**
   * PDD `dccff87b` — open the relations editor for the read-view «Edit relations»
   * affordance. Reuses the already-registered `exocortex:edit-properties`
   * command (the SAME flow as Cmd+P and the ribbon — single source of truth)
   * via Obsidian-core `app.commands.executeCommandById`; the command operates on
   * the active file, which IS the asset whose Relations block this is. Parity-
   * safe: Obsidian-core API only, no Node fs, no platform gate → identical on
   * desktop AND mobile (Desktop↔Mobile Command Parity invariant).
   */
  private openRelationsEditor(): void {
    // `app.commands` is not in Obsidian's public typings — narrow structurally
    // instead of disabling no-explicit-any (lint-staged debt fix, no behaviour change).
    const commands = (
      this.app as unknown as {
        commands?: { executeCommandById?: (id: string) => unknown };
      }
    ).commands;
    if (typeof commands?.executeCommandById === "function") {
      commands.executeCommandById("exocortex:edit-properties");
    }
  }

  async render(
    el: HTMLElement,
    relations: AssetRelation[],
    config: UniversalLayoutConfig,
    renderHeader?: (container: HTMLElement, sectionId: string, title: string) => void,
    isCollapsed?: boolean,
    // PDD `dccff87b` — the asset whose read-view Relations block this is. When
    // provided, a block-level «Edit relations» affordance is wired (opens this
    // asset's property-editor). Optional → legacy callers render no affordance
    // (additive, zero read-view regression).
    currentFile?: TFile,
    // RFC 40ac205a phase 1 — the empty-state text: «No related assets yet», or
    // RELATIONS_ALL_SHOWN_TEXT when a Layout's blocks show every relation.
    emptyText: string = RELATIONS_EMPTY_TEXT,
  ): Promise<void> {
    const container = el.createDiv({ cls: "exocortex-assets-relations" });

    // Render collapsible header if function provided
    if (renderHeader) {
      renderHeader(container, "relations", "Asset Relations");
    }

    // Create content container
    const contentContainer = container.createDiv({
      cls: "exocortex-section-content",
      attr: {
        "data-collapsed": (isCollapsed || false).toString(),
      },
    });

    // Only render content if not collapsed
    if (isCollapsed) {
      return;
    }

    // F11 — empty-state: render a muted "No related assets yet" affordance
    // instead of an early return, so the section is discoverable on a
    // freshly-created asset with no backlinks/children (a first-run tester's
    // very first Area/Project/Task). Consistent with the cold-start COMMANDS
    // skeleton, but settled (no pulse): this is a genuine empty result, not a
    // transient indexing placeholder.
    if (relations.length === 0) {
      const emptyEl = contentContainer.createDiv({
        cls: "exocortex-relations-empty",
        text: emptyText,
      });
      // PDD `4d7decb9` — empty-state «+ Add relation» affordance. The ≥1-branch
      // block-level «Edit relations» button never renders here (no relations to
      // attach it to), so on a zero-relations asset — exactly the new-user /
      // first-run empty-state — the only path to the FIRST relation was Cmd+P.
      // When the renderer knows the asset (currentFile), surface a clickable
      // «+ Add relation» button INSIDE the empty-state section, right under the
      // muted "No related assets yet" text (placement decision per AC #3: it
      // lives in the empty-state block since there is no Relations table to host
      // a block-level affordance). It opens the SAME relations editor as the
      // ≥1-branch affordance and Cmd+P via openRelationsEditor() (single source
      // of truth → exocortex:edit-properties command). currentFile-gated →
      // legacy callers render no affordance (additive, zero read-view
      // regression). Parity-safe: Obsidian-core executeCommandById only, no
      // platform gate (Desktop↔Mobile Command Parity invariant).
      if (currentFile) {
        const addRelationBtn = emptyEl.createEl("button", {
          cls: "exocortex-relations-empty-add",
          text: RELATIONS_EMPTY_ADD_TEXT,
          attr: {
            type: "button",
            "aria-label": "Add relation",
            title: "Add relation",
          },
        });
        addRelationBtn.addEventListener("click", () =>
          this.openRelationsEditor(),
        );
      }
      return;
    }

    this.reactRenderer.render(
      contentContainer,
      React.createElement(AssetRelationsTableWithToggle, {
        relations,
        groupByProperty: true,
        sortBy: config.sortBy || "title",
        sortOrder: config.sortOrder || "asc",
        showProperties: config.showProperties || [],
        groupSpecificProperties: this.buildGroupSpecificProperties(),
        showEffortVotes: this.settings.showEffortVotes,
        onToggleEffortVotes: async () => {
          this.settings.showEffortVotes = !this.settings.showEffortVotes;
          await this.plugin.saveSettings();
          await this.refresh();
        },
        showArchived: this.settings.showArchivedAssets,
        onToggleArchived: async () => {
          this.settings.showArchivedAssets = !this.settings.showArchivedAssets;
          await this.plugin.saveSettings();
          await this.refresh();
        },
        onAssetClick: async (path: string, event: React.MouseEvent) => {
          const isModPressed = Keymap.isModEvent(
            event.nativeEvent as MouseEvent,
          );

          if (isModPressed) {
            await this.app.workspace.openLinkText(path, "", "tab");
          } else {
            await this.app.workspace.openLinkText(path, "", false);
          }
        },
        getAssetLabel: (path: string) => this.metadataService.getAssetLabel(path),
        resolveAccent: (classRef: string) =>
          this.plugin.themeResolver?.resolveAccent(classRef) ?? null,
        // PDD `dccff87b` — block-level «Edit relations» affordance, wired only
        // when the renderer knows the asset (currentFile). Opens this asset's
        // property-editor via the registered edit-properties command.
        onEditRelations: currentFile
          ? () => this.openRelationsEditor()
          : undefined,
      }),
    );
  }
}
