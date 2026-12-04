/**
 * ems__Bug 7688ef23 — CLI ↔ plugin parity of the rename-to-uid link rewrite,
 * PLUGIN half. The CLI half drives the same table
 * (`packages/test-utils/src/fixtures/wikilinkRewriteParity.ts`) through
 * `FileSystemVaultAdapter.updateLinks`; this suite drives it through
 * `ObsidianVaultAdapter.updateLinks` over the Obsidian test double.
 *
 * Before the fix the plugin ran its own `collapseRegex`: every `#Heading` /
 * `^block` anchor was dropped (P2, P3, P5, P10) and links inside fenced and
 * inline code were rewritten (P7, P8), which the CLI skips. Note embeds are
 * rewritten in BOTH paths (P6, P11, P13 — req 8dc90308 amended 2026-12-04),
 * file embeds with an extension are not (P12), and a table link's escaped
 * alias pipe `\|` is not glued to the anchor (P14, P15).
 *
 * W1 pins the write policy: a file the rewrite does not change is not written
 * (the CLI writes only files with replacements; the old plugin wrote every
 * candidate). P10 also pins that the renamed file itself is a candidate even
 * when Obsidian's `resolvedLinks` did not record its self-link.
 */
import { App, MetadataCache, TFile, Vault } from "obsidian";
import { ObsidianVaultAdapter } from "../../../src/adapters/ObsidianVaultAdapter";
import {
  PARITY_NEW,
  PARITY_OLD,
  WIKILINK_PARITY_ROWS,
} from "../../../../test-utils/src/fixtures/wikilinkRewriteParity";

const OLD_PATH = `notes/${PARITY_OLD}.md`;
const NEW_PATH = `notes/${PARITY_NEW}.md`;
const SOURCE_PATH = "notes/source.md";
const RENAMED_BODY = "---\nexo__Asset_uid: x\n---\n# Old Note\n";

function tfile(path: string): TFile {
  const f = Object.create(TFile.prototype) as TFile;
  const basename = path.replace(/\.md$/, "").split("/").pop() ?? path;
  Object.assign(f, { path, basename, name: `${basename}.md`, parent: null });
  return f;
}

/** Runs `updateLinks` over an in-memory vault; returns the writes by path. */
async function runPlugin(
  files: Record<string, string>,
  resolvedLinks: Record<string, Record<string, number>>,
): Promise<Map<string, string>> {
  const tfiles = new Map(Object.keys(files).map((p) => [p, tfile(p)]));
  const writes = new Map<string, string>();
  const vault = {
    getAbstractFileByPath: jest.fn((p: string) => tfiles.get(p) ?? null),
    read: jest.fn(async (f: TFile) => files[f.path]),
    modify: jest.fn(async (f: TFile, data: string) => {
      writes.set(f.path, data);
    }),
  } as unknown as Vault;
  const metadataCache = { resolvedLinks } as unknown as MetadataCache;
  const app = { metadataCache } as unknown as App;
  const adapter = new ObsidianVaultAdapter(vault, metadataCache, app);
  await adapter.updateLinks(OLD_PATH, NEW_PATH, PARITY_OLD);
  return writes;
}

describe("ems__Bug 7688ef23: plugin updateLinks matches the CLI rewrite", () => {
  for (const row of WIKILINK_PARITY_ROWS) {
    it(`${row.axis} ${row.title} @req:8dc90308-e3e8-4f46-918a-c7757dd4b675`, async () => {
      if (row.where === "self") {
        // Obsidian did not record the self-link — the renamed file is still a
        // candidate (it is rewritten BEFORE the rename).
        const writes = await runPlugin({ [OLD_PATH]: row.input }, {});
        expect(writes.get(OLD_PATH)).toBe(row.expected);
        return;
      }
      const writes = await runPlugin(
        { [SOURCE_PATH]: row.input, [OLD_PATH]: RENAMED_BODY },
        { [SOURCE_PATH]: { [OLD_PATH]: 1 } },
      );
      if (row.expected === row.input) {
        expect(writes.has(SOURCE_PATH)).toBe(false);
      } else {
        expect(writes.get(SOURCE_PATH)).toBe(row.expected);
      }
      // The renamed file has no link to itself here — nothing to write.
      expect(writes.has(OLD_PATH)).toBe(false);
    });
  }

  it("W1 a candidate whose text the rewrite does not change is not written", async () => {
    const writes = await runPlugin(
      { [SOURCE_PATH]: "Only `[[Old Note]]` in code.\n", [OLD_PATH]: RENAMED_BODY },
      { [SOURCE_PATH]: { [OLD_PATH]: 1 } },
    );
    expect(writes.size).toBe(0);
  });
});
