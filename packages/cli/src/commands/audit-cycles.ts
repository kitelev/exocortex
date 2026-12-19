import { Command } from "commander";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  levels,
  scanCycles,
  type Level,
} from "../services/dependencyGraphProvider.js";
import { ErrorHandler } from "../utils/ErrorHandler.js";
import {
  CLIError,
  InvalidArgumentsError,
  OperationFailedError,
  PermissionDeniedError,
  VaultNotFoundError,
} from "../utils/errors/index.js";

type Result = Awaited<ReturnType<typeof scanCycles>>;
function render(result: Result, compact: boolean) {
  const lines = [result.verdict + " " + result.vaultPath + ": cycles audit"];
  function details(items: Result["diagnostics"]) {
    for (const d of items)
      lines.push(
        [
          d.code,
          d.path,
          d.predicate,
          d.ref,
          d.message,
          ...(d.candidates ?? []).map((c) => c.path),
        ]
          .filter(Boolean)
          .join(" "),
      );
  }
  details(result.diagnostics);
  for (const l of result.levels) {
    if (compact && l.verdict === "OK") continue;
    lines.push(
      [
        l.level,
        l.verdict,
        "nodes=" + l.nodeCount,
        "edges=" + l.edgeCount,
        "cyclic-components=" + l.components.length,
      ].join(" "),
    );
    details(l.diagnostics);
    for (const c of l.components) {
      const labels = new Map(c.members.map((m) => [m.uid, m.label]));
      const unique = new Set(labels.values()).size === labels.size;
      const display = (uid: string) =>
        unique ? labels.get(uid) : labels.get(uid) + " (" + uid + ")";
      lines.push("  witness: " + c.witness.map(display).join(" -> "));
      if (!compact) {
        for (const m of c.members)
          lines.push("  " + m.label + " " + m.uid + " " + m.path);
        for (const e of c.edges)
          lines.push("  " + e.source + " -> " + e.target);
      }
    }
  }
  return lines.join("\n");
}
export function auditFailure(error: unknown, path: string) {
  if (error instanceof CLIError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT" || code === "ENOTDIR")
    return new VaultNotFoundError(path);
  if (code === "EACCES" || code === "EPERM")
    return new PermissionDeniedError(path, "read");
  return new OperationFailedError("audit cycles", String(error));
}
export function auditCyclesCommand() {
  return new Command("cycles")
    .description(
      "Check declared dependency cycles in one local vault (0 OK, 1 FAIL, 2 BROKEN)",
    )
    .requiredOption("--vault <path>", "Vault or registry root")
    .option("--level <level>", "all|assetspace|profile|ontology", "all")
    .option("--output <type>", "text|json", "text")
    .option("--check", "Compact text for CI, preserving exit codes")
    .addHelpText(
      "after",
      "Example: exocortex-cli audit cycles --vault ./registry --level assetspace --check",
    )
    .action(
      async ({
        vault,
        level,
        output,
        check,
      }: {
        vault: string;
        level: string;
        output: string;
        check?: boolean;
      }) => {
        ErrorHandler.setFormat(output === "json" ? "json" : "text");
        const path = resolve(vault);
        try {
          if (
            !vault.trim() ||
            !["all", ...levels].includes(level) ||
            !["text", "json"].includes(output)
          )
            throw new InvalidArgumentsError(
              "Expected a vault, --level all|assetspace|profile|ontology and --output text|json",
            );
          if (!(await stat(path)).isDirectory())
            throw new VaultNotFoundError(path);
          const result = await scanCycles(path, level as Level | "all");
          if (output === "json") console.log(JSON.stringify(result, null, 2));
          else
            (result.clean ? console.log : console.error)(
              render(result, !!check),
            );
          process.exitCode =
            result.verdict === "BROKEN" ? 2 : result.clean ? 0 : 1;
        } catch (error) {
          ErrorHandler.handle(auditFailure(error, path), {
            command: "audit cycles",
          });
        }
      },
    );
}
