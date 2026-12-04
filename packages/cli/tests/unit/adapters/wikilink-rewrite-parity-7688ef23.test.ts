/**
 * ems__Bug 7688ef23 — CLI ↔ plugin parity of the rename-to-uid link rewrite,
 * CLI half. The plugin half drives the same table
 * (`packages/test-utils/src/fixtures/wikilinkRewriteParity.ts`) through
 * `ObsidianVaultAdapter.updateLinks`; this suite drives it through the REAL
 * `FileSystemVaultAdapter.updateLinks` on a temp vault — the path
 * `RenameToUidService` calls before the rename.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { FileSystemVaultAdapter } from "../../../src/adapters/FileSystemVaultAdapter.js";
import {
  PARITY_NEW,
  PARITY_OLD,
  WIKILINK_PARITY_ROWS,
} from "../../../../test-utils/src/fixtures/wikilinkRewriteParity.js";

const OLD_REL = `notes/${PARITY_OLD}.md`;
const NEW_REL = `notes/${PARITY_NEW}.md`;
const SOURCE_REL = "notes/source.md";
const RENAMED_BODY = "---\nexo__Asset_uid: x\n---\n# Old Note\n";

describe("ems__Bug 7688ef23: CLI updateLinks — the parity table", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "parity-7688ef23-"));
    fs.mkdirSync(path.join(root, "notes"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const row of WIKILINK_PARITY_ROWS) {
    it(`${row.axis} ${row.title} @req:8dc90308-e3e8-4f46-918a-c7757dd4b675`, async () => {
      if (row.where === "self") {
        fs.writeFileSync(path.join(root, OLD_REL), row.input);
      } else {
        fs.writeFileSync(path.join(root, OLD_REL), RENAMED_BODY);
        fs.writeFileSync(path.join(root, SOURCE_REL), row.input);
      }

      await new FileSystemVaultAdapter(root).updateLinks(
        OLD_REL,
        NEW_REL,
        PARITY_OLD,
      );

      const checked = row.where === "self" ? OLD_REL : SOURCE_REL;
      expect(fs.readFileSync(path.join(root, checked), "utf-8")).toBe(
        row.expected,
      );
      if (row.where === "inbound") {
        expect(fs.readFileSync(path.join(root, OLD_REL), "utf-8")).toBe(
          RENAMED_BODY,
        );
      }
    });
  }
});
