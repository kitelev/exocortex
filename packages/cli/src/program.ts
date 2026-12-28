import "reflect-metadata";
import { Command } from "commander";
import { sparqlQueryCommand } from "./commands/sparql-query.js";
import { sparqlIndexCommand } from "./commands/sparql-index.js";
import { resolveCommand } from "./commands/resolve.js";
import { resolveButtonsCommand } from "./commands/resolve-buttons.js";
import { resolveDisplayNameCommand } from "./commands/resolve-display-name.js";
import { cardCommand } from "./commands/card.js";
import { validateCommand } from "./commands/validate.js";
import { classesCommand } from "./commands/classes.js";
import { runQueryCommand } from "./commands/run-query.js";
import { createCommand } from "./commands/create.js";
import { sessionEventAppendCommand } from "./commands/session-event-append.js";
import { createBatchCommand } from "./commands/create-batch.js";
import { setPropertyCommand } from "./commands/set-property.js";
import { removePropertyCommand } from "./commands/remove-property.js";
import { deleteAssetCommand } from "./commands/delete-asset.js";
import { setBodyCommand } from "./commands/set-body.js";
import { getBodyCommand } from "./commands/get-body.js";
import { repairFrontmatterCommand } from "./commands/repair-frontmatter.js";
import { findCommand } from "./commands/find.js";
import { applyCommand } from "./commands/apply.js";
import { auditCommand } from "./commands/audit.js";
import { scaffoldCommand } from "./commands/scaffold-validation.js";
import { applyProfileCommand } from "./commands/apply-profile.js";
import { bootstrapCommand } from "./commands/bootstrap.js";
import { assetSpaceAddCommand } from "./commands/assetspace-add.js";
import { assetSpaceRemoveCommand } from "./commands/assetspace-remove.js";
import { resolveDepsCommand } from "./commands/resolve-deps.js";
import { exosyncParityCommand } from "./commands/exosync-parity.js";
import { exosyncCommand } from "./commands/exosync-sync.js";
import { storeCommand } from "./commands/store.js";
import { cacheCommand } from "./commands/cache.js";
import { mcpCommand } from "./commands/mcp.js";
import { mcpAuthCommand } from "./commands/mcp-auth.js";

// Version injected at build time by esbuild (see esbuild.config.mjs)
declare const __CLI_VERSION__: string;

/**
 * Create the CLI program with all commands registered.
 * Exported for testing (kept side-effect-free — the bin entry in index.ts
 * is the only place that calls `.parse()`).
 *
 * RFC 8e83442b (CLI v16.0) — Unix-style surface:
 *   5 verbs: find, apply, query, index, validate.
 *   Removed: batch, batch-repair, command, dyncommand, exoql, convert, sparql (deprecated alias).
 */
export function createProgram(version?: string): Command {
  const program = new Command();

  program
    .name("exocortex")
    .description(
      "CLI tool for Exocortex knowledge management system - SPARQL queries, task management, and more",
    )
    .version(version ?? __CLI_VERSION__);

  // Five core verbs (RFC 8e83442b)
  program.addCommand(findCommand());
  program.addCommand(applyCommand());
  program.addCommand(sparqlQueryCommand());
  program.addCommand(sparqlIndexCommand());
  program.addCommand(validateCommand());

  // Auxiliary commands retained from v15
  program.addCommand(resolveCommand());
  // Issue #3833 — authoritative inline-button-visibility oracle
  // (binding-match ∩ precondition-eval; strictly more complete than
  // `apply --dry-run`, which is precondition-only).
  program.addCommand(resolveButtonsCommand());
  program.addCommand(resolveDisplayNameCommand());
  program.addCommand(cardCommand());
  program.addCommand(classesCommand());
  // req 2678df55 — read axis: standalone verb to execute a query__NamedQuery
  // asset by UID (read-only). `classes`/`describe-class` consume the same
  // mechanism (their introspection SPARQL lives in vault query__NamedQuery
  // assets).
  program.addCommand(runQueryCommand());
  program.addCommand(createCommand());
  // req 357efdab — no live authority adapter is installed.
  program.addCommand(sessionEventAppendCommand());
  // req 1848dff9 (issue #4347) — many assets from one JSON file in ONE
  // invocation: every item through create's own planCreate, all-or-nothing.
  program.addCommand(createBatchCommand());
  // Issues #3795 / #3848 — generic guarded mutation primitive: set an arbitrary
  // non-guarded frontmatter property (incl. exo__Asset_isDefinedBy repoint) on an
  // existing asset via the CLI, closing the "raw-Edit a property" dogfooding gap.
  // Refuses state-machine-guarded properties (status/zone/parent/label/…) so their
  // dedicated `apply` commands are not bypassed.
  program.addCommand(setPropertyCommand());
  // remove-property — the DELETE-side counterpart of set-property (#3926):
  // deletes a non-guarded frontmatter property, sharing the same guard denylists.
  program.addCommand(removePropertyCommand());
  // set-body — overwrite the markdown BODY of an existing asset (#3943): the
  // body-rewrite counterpart of set-property (frontmatter) / create --body-file
  // (new asset). Closes the "raw backup→rm→Write to rewrite a body" dogfood gap.
  program.addCommand(setBodyCommand());
  // get-body — the READ counterpart of set-body (req 9de09856): prints the body
  // to stdout so a body can be APPENDED to (read → modify → set-body) instead of
  // rewritten from memory. Load-bearing property: its output piped back into
  // `set-body --body-file -` is a no-op, i.e. both verbs cut the
  // frontmatter/body boundary identically.
  program.addCommand(getBodyCommand());
  // repair-frontmatter — raw-text dedupe of duplicated top-level YAML keys
  // (keep-last). The dogfood-clean repair for the invisible/unrepairable
  // duplicate-key class (#3800): fixes a file the parser itself cannot read.
  program.addCommand(repairFrontmatterCommand());
  // delete-asset — move an asset with no incoming references (in THIS vault)
  // into <vault>/.trash/ (req 8fe9d75d, RFC 118592f5 step 1). A root verb on
  // purpose: the founder decided "no button, CLI only" (2026-12-03), so it is
  // not a homoiconic command bound to a class.
  program.addCommand(deleteAssetCommand());

  // RFC 9d20c91f Phase 4+1 — regression-detection audits
  program.addCommand(auditCommand());
  program.addCommand(scaffoldCommand());

  // RFC 22b50a17 Phase 1b — apply CLI scaffold (Phase 3 wires orchestrator)
  program.addCommand(applyProfileCommand());

  // RFC 13da049f Phase 6.2 + 6.3 — Bootstrap + Add AssetSpace CLI
  program.addCommand(bootstrapCommand());
  program.addCommand(assetSpaceAddCommand());
  // #e6b8827c — unmount a single AssetSpace (inverse of assetspace-add)
  program.addCommand(assetSpaceRemoveCommand());
  // RFC daa1988f Ф1 — the device store of asset-space revisions (req 842520ce).
  program.addCommand(storeCommand());

  // Issue #3513 (builds on #3511) — registry-driven dependsOn resolution for
  // the per-AssetSpace SHACL CI gate.
  program.addCommand(resolveDepsCommand());

  // RFC 4e4dc453 Phase E (E1) — ExoSync M1/M2 parity report (read-only)
  program.addCommand(exosyncParityCommand());

  // RFC 4e4dc453 Phase B parity (EKA M3.7) — ExoSync sync/pull/push from the CLI
  program.addCommand(exosyncCommand());

  // Issue #3981 — SPARQL query-result cache maintenance (clear / stats).
  // Complements the automatic size/count-cap eviction in QueryResultCache.set.
  program.addCommand(cacheCommand());

  // Project 38800c80 W6 / req 264ccef6 — MCP stdio server (TRANSPORT entry-point,
  // not a domain verb): exposes create_asset / create_effort tools that re-invoke
  // this CLI with an argument VECTOR, so agent-supplied labels, bodies and
  // property values are never reinterpreted by a shell.
  program.addCommand(mcpCommand(version ?? __CLI_VERSION__));

  // Req 4153eb29 — administration of the OAuth state of `mcp --http`
  // (TOTP and passkey enrolment, token list, revoke-all): local commands only.
  program.addCommand(mcpAuthCommand());

  return program;
}
