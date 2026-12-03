import { describe, it, expect } from "@jest/globals";
import { tableCells } from "../../src/openspec.js";

/**
 * `tableCells` lost its regex lookbehind (eslint-plugin-obsidianmd 0.6,
 * regex-lookbehind). These axes pin that the character scan computes the same split
 * the former `inner.split(/(?<!\\)\|/)` did.
 */

// The former implementation, kept verbatim as the oracle. Tests are outside the
// lint gate's `src` scope, so the lookbehind is allowed here.
function formerTableCells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return inner.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

describe("tableCells", () => {
  it("splits on unescaped pipes and unescapes \\| inside a cell", () => {
    expect(tableCells("| a | b \\| c | d |")).toEqual(["a", "b | c", "d"]);
  });

  it("keeps a leading empty cell and an escaped pipe right after a cell break", () => {
    expect(tableCells("|| x |\\|y |")).toEqual(["", "x", "|y"]);
  });

  it("agrees with the former lookbehind split on generated rows", () => {
    let seed = 0x5eed;
    const next = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % n;
    };
    const alphabet = ["|", "|", "\\", "\\|", "a", "b", " "];
    let disagreements = 0;
    let withEscape = 0;
    for (let i = 0; i < 20000; i++) {
      let line = "";
      const len = 1 + next(14);
      for (let k = 0; k < len; k++) line += alphabet[next(alphabet.length)];
      if (line.includes("\\|")) withEscape++;
      if (JSON.stringify(tableCells(line)) !== JSON.stringify(formerTableCells(line))) {
        disagreements++;
      }
    }
    // Canary: the generator must produce escaped pipes, or the agreement is vacuous.
    expect(withEscape).toBeGreaterThan(5000);
    expect(disagreements).toBe(0);
  });
});
