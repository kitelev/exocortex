/**
 * ONE table of rename-to-uid link rewrites, driven through BOTH adapters'
 * `updateLinks` (ems__Bug 7688ef23, CLI ↔ plugin parity):
 *   - packages/cli/tests/unit/adapters/wikilink-rewrite-parity-7688ef23.test.ts
 *     (`FileSystemVaultAdapter` on a temp vault),
 *   - packages/obsidian-plugin/tests/unit/adapters/wikilink-rewrite-parity-7688ef23.test.ts
 *     (`ObsidianVaultAdapter` over the Obsidian mock).
 * Both suites assert the SAME literal `expected` for the SAME `input`, so a
 * divergence of either path reddens the row in that path's suite.
 *
 * `expected` is literal on purpose: an equality of the two paths computed at
 * run time would stay green if both broke the same way.
 */
export const PARITY_OLD = "Old Note";
export const PARITY_NEW = "7688ef23-0000-4000-8000-00000000a1a1";

export interface WikilinkParityRow {
  /** Axis name — first token of the `it` title (mutant-driver machine key). */
  axis: string;
  title: string;
  input: string;
  expected: string;
  /**
   * `self`: the link lives in the renamed file itself (rewritten before the
   * rename — ems__Bug 5b4de3bf). Otherwise it lives in another file that links
   * to the renamed one.
   */
  where: "inbound" | "self";
}

export const WIKILINK_PARITY_ROWS: WikilinkParityRow[] = [
  {
    axis: "P1",
    title: "bare link becomes [[uid]]",
    input: "See [[Old Note]] here.\n",
    expected: `See [[${PARITY_NEW}]] here.\n`,
    where: "inbound",
  },
  {
    axis: "P2",
    title: "heading anchor is KEPT",
    input: "See [[Old Note#Раздел]] here.\n",
    expected: `See [[${PARITY_NEW}#Раздел]] here.\n`,
    where: "inbound",
  },
  {
    axis: "P3",
    title: "block anchor is KEPT",
    input: "See [[Old Note^block-1]] here.\n",
    expected: `See [[${PARITY_NEW}^block-1]] here.\n`,
    where: "inbound",
  },
  {
    axis: "P4",
    title: "alias is dropped",
    input: "See [[Old Note|алиас]] here.\n",
    expected: `See [[${PARITY_NEW}]] here.\n`,
    where: "inbound",
  },
  {
    axis: "P5",
    title: "heading anchor kept, alias dropped",
    input: "See [[Old Note#Раздел|алиас]] here.\n",
    expected: `See [[${PARITY_NEW}#Раздел]] here.\n`,
    where: "inbound",
  },
  {
    axis: "P6",
    title: "note embed is rewritten and stays an embed",
    input: "Embed ![[Old Note]] and link [[Old Note]].\n",
    expected: `Embed ![[${PARITY_NEW}]] and link [[${PARITY_NEW}]].\n`,
    where: "inbound",
  },
  {
    axis: "P7",
    title: "link inside fenced code is left alone",
    input: "Before [[Old Note]]\n```\ncode [[Old Note]]\n```\n",
    expected: `Before [[${PARITY_NEW}]]\n\`\`\`\ncode [[Old Note]]\n\`\`\`\n`,
    where: "inbound",
  },
  {
    axis: "P8",
    title: "link inside inline code is left alone",
    input: "Inline `[[Old Note]]` and [[Old Note]].\n",
    expected: `Inline \`[[Old Note]]\` and [[${PARITY_NEW}]].\n`,
    where: "inbound",
  },
  {
    axis: "P9",
    title: "a longer name sharing the prefix is not touched",
    input: "Other [[Old Note 2]] and [[Old Notes#x]].\n",
    expected: "Other [[Old Note 2]] and [[Old Notes#x]].\n",
    where: "inbound",
  },
  {
    axis: "P11",
    title: "note embed keeps its anchor, drops its alias",
    input: "Embed ![[Old Note#Раздел]] and ![[Old Note|x]].\n",
    expected: `Embed ![[${PARITY_NEW}#Раздел]] and ![[${PARITY_NEW}]].\n`,
    where: "inbound",
  },
  {
    axis: "P12",
    title: "file embeds with an extension are not touched",
    input: "Pic ![[Old Note.png]], doc ![[Old Note.pdf|300]], link [[Old Note.png]].\n",
    expected:
      "Pic ![[Old Note.png]], doc ![[Old Note.pdf|300]], link [[Old Note.png]].\n",
    where: "inbound",
  },
  {
    axis: "P13",
    title: "note embed inside code is left alone",
    input: "Code `![[Old Note]]` and ![[Old Note]].\n",
    expected: `Code \`![[Old Note]]\` and ![[${PARITY_NEW}]].\n`,
    where: "inbound",
  },
  {
    axis: "P14",
    title: "table link with an escaped alias pipe keeps its anchor",
    input: "| [[Old Note#Раздел\\|a]] | x |\n",
    expected: `| [[${PARITY_NEW}#Раздел]] | x |\n`,
    where: "inbound",
  },
  {
    axis: "P15",
    title: "table embed with an escaped size pipe is rewritten",
    input: "| ![[Old Note\\|300]] |\n",
    expected: `| ![[${PARITY_NEW}]] |\n`,
    where: "inbound",
  },
  {
    axis: "P10",
    title: "self-link in the renamed file keeps its anchor",
    input: "---\nexo__Asset_uid: x\n---\nJump to [[Old Note#Раздел]].\n",
    expected: `---\nexo__Asset_uid: x\n---\nJump to [[${PARITY_NEW}#Раздел]].\n`,
    where: "self",
  },
];
