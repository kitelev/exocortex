import { it, expect, jest } from "@jest/globals";
import { auditFailure } from "../../../src/commands/audit-cycles.js";
import { auditCommand } from "../../../src/commands/audit.js";
import { scanCycles } from "../../../src/services/dependencyGraphProvider.js";
import { PROFILE_CLASS_UID } from "../../../src/services/CliProfileResolver.js";

const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
function profile(uid: string, imports: unknown, label = "same") {
  return [
    "---",
    "exo__Asset_uid: " + uid,
    "exo__Asset_label: " + label,
    'exo__Instance_class: "[[' + PROFILE_CLASS_UID + '|Profile]]"',
    "exo__Profile_imports: " + JSON.stringify(imports),
    "---",
    "[[ignored]]",
  ].join("\n");
}
async function scan(files: Record<string, string>) {
  const readFile = jest.fn(async (path: string) => {
    if (files[path] === "unreadable") throw Error();
    return files[path];
  });
  const result = await scanCycles("/vault", "profile", {
    getMarkdownFiles: async () => Object.keys(files),
    readFile,
  });
  return { result, readFile, level: result.levels[0] };
}
it("registers required --vault, preserves typed error codes for misleading paths", () => {
  const command = auditCommand().commands.find((c) => c.name() === "cycles");
  expect(command?.options.find((o) => o.long === "--vault")?.mandatory).toBe(
    true,
  );
  expect(auditFailure({ code: "EACCES" }, "modified").exitCode).toBe(4);
  expect(auditFailure(new Error("not found"), "modified").exitCode).toBe(5);
});
it("reads each included file once and resolves scalar path, alias, UID and array edges", async () => {
  const { level, readFile } = await scan({
    "a.md": profile(a, [
      "[[sub/b.md#anchor|name]]",
      b.toUpperCase(),
      "[[beta]]",
    ]),
    "sub/b.md": profile(b, a).replace("---\n", "---\naliases: [beta]\n"),
    "09 Templates/b.md": "unreadable",
    "node_modules/x.md": "unreadable",
  });
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(level).toMatchObject({
    verdict: "FAIL",
    edgeCount: 2,
    components: [{ witness: [a, b, a] }],
  });
});
it("never silently drops unreadable, unterminated or malformed input", async () => {
  const { result, level } = await scan({
    "a.md": profile(a, [a, "same", ["raw"], "", 42, "unknown"]),
    "b.md": profile(b, null),
    "z.md": "unreadable",
    "c.md": "---\nfoo: 1",
    "d.md": "---\nexo__Profile_imports: abc\n---",
  });
  expect(result.verdict).toBe("BROKEN");
  expect(result.diagnostics.map((d) => d.code)).toEqual([
    "unterminated",
    "read-error",
  ]);
  expect(level.components[0].witness).toEqual([a, a]);
  expect(level.diagnostics.map((d) => d.code)).toEqual(
    expect.arrayContaining([
      "invalid-reference",
      "wrong-source-class",
      "ambiguous",
      "unresolved",
    ]),
  );
});
it("rejects duplicate identities, missing UID, wrong class and UUID-as-label fallback", async () => {
  const { level } = await scan({
    "a.md": profile(a, [b, "wrong"]),
    "b.md": profile("", [], b),
    "other.md": profile("cccccccc-cccc-4ccc-8ccc-cccccccccccc", [], "wrong")
      .replace(PROFILE_CLASS_UID, "exo__Ontology")
      .replace("exo__Profile_imports", "ignored"),
  });
  expect(level.diagnostics.map((d) => d.code)).toEqual(
    expect.arrayContaining(["invalid-uid", "invalid-target", "unresolved"]),
  );
  expect(
    (
      await scan({ "1.md": profile(a, []), "2.md": profile(a, []) })
    ).level.diagnostics.map((d) => d.code),
  ).toContain("duplicate-uid");
});
