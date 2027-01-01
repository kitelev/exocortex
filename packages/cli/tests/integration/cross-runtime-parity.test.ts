/**
 * P1.13 — Exercise the CLI's projected shape graph and the actual store
 * validator used on save. Both receive the same converted vault.
 */
import { beforeAll, describe, expect, it } from "@jest/globals";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  InMemoryTripleStore,
  NoteToRDFConverter,
  validateShaclStore,
  type ValidationReport,
  type Violation,
} from "@kitelev/exocortex-core";
import { FileSystemVaultAdapter } from "../../src/adapters/FileSystemVaultAdapter.js";
import { runShapesValidation } from "../../src/commands/validate-schema.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/shacl-integration",
);

function canonical(violations: Violation[]) {
  return [...violations].sort((a, b) =>
    a.focusNode.localeCompare(b.focusNode) ||
    a.propertyPath.localeCompare(b.propertyPath),
  );
}

describe("P1.13 — Cross-runtime SHACL parity", () => {
  let cli: ValidationReport;
  let plugin: ValidationReport;

  beforeAll(async () => {
    const converter = new NoteToRDFConverter(new FileSystemVaultAdapter(fixture));
    const triples = await converter.convertVault();
    const store = new InMemoryTripleStore();
    await store.addAll(triples);
    cli = await runShapesValidation(fixture, triples);
    const result = await validateShaclStore(store);
    if (!result) throw new Error("Expected shapes in the integration fixture");
    plugin = result;
  });

  it("retains violations in both runtimes", () => {
    for (const report of [cli, plugin]) {
      expect(report.conforms).toBe(false);
      expect(report.violations.length).toBeGreaterThan(0);
    }
  });

  it("keeps each report in canonical order", () => {
    for (const report of [cli, plugin]) {
      expect(report.violations).toEqual(canonical(report.violations));
    }
  });

  it("produces byte-identical reports", () => {
    expect(plugin).toEqual(cli);
    expect(JSON.stringify(plugin)).toBe(JSON.stringify(cli));
  });

  it("skips the plugin validation pass when the store has no shapes", async () => {
    expect(await validateShaclStore(new InMemoryTripleStore())).toBeUndefined();
  });
});
