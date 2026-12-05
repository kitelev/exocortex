/**
 * ems__Bug abe9df57: the `--token` help of every `exosync` command and of
 * `exosync-parity` names the GitLab path, not only the GitHub one.
 */
import { describe, it, expect } from "@jest/globals";
import type { Command } from "commander";
import { exosyncCommand } from "../../../src/commands/exosync-sync";
import { exosyncParityCommand } from "../../../src/commands/exosync-parity";

function withToken(cmd: Command, path: string): Array<[string, Command]> {
  const own: Array<[string, Command]> = cmd.options.some((o) => o.long === "--token")
    ? [[path, cmd]]
    : [];
  return own.concat(cmd.commands.flatMap((c) => withToken(c, `${path} ${c.name()}`)));
}

const COMMANDS = [
  ...withToken(exosyncCommand(), "exosync"),
  ...withToken(exosyncParityCommand(), "exosync-parity"),
];

const describeOption = (cmd: Command, long: string): string =>
  cmd.options.find((o) => o.long === long)?.description ?? "";

describe("exosync --token help (ems__Bug abe9df57)", () => {
  it("W0 the commands that take --token", () => {
    expect(COMMANDS.map(([name]) => name).sort()).toEqual([
      "exosync dedup-uids",
      "exosync pull",
      "exosync push",
      "exosync quarantine list",
      "exosync quarantine resolve",
      "exosync sync",
      "exosync-parity",
    ]);
  });

  const REMOTE = COMMANDS.filter(([name]) => name !== "exosync dedup-uids");

  it("D1 exosync dedup-uids says its token options are ignored", () => {
    const [, cmd] = COMMANDS.find(([name]) => name === "exosync dedup-uids")!;
    for (const long of ["--token", "--token-from-gh"]) {
      expect(describeOption(cmd, long)).toBe(
        "Ignored: dedup-uids reads local files only and makes no request",
      );
    }
  });

  it.each(REMOTE.map(([name, cmd], i) => [`W${i + 1}`, name, cmd] as const))(
    "%s %s names the GitLab token path and keeps the GitHub one",
    (_axis, _name, cmd) => {
      const token = describeOption(cmd, "--token");
      expect(token).toContain("GitHub PAT (or env GITHUB_TOKEN / GH_TOKEN)");
      expect(token).toContain("host other than github.com");
      expect(token).toContain("the GitLab token (or env GITLAB_TOKEN)");
      expect(describeOption(cmd, "--token-from-gh")).toContain(
        "github.com only; refused for any other host",
      );
    },
  );
});
