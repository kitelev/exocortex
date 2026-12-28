/** Disposable child-process fixture only. Never shipped as a CLI authority. */
import "reflect-metadata";
import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { sessionEventAppendCommand } from "../../src/commands/session-event-append.js";
import type {
  AppendCheckpoint,
  SessionEventGrant,
} from "../../src/services/SessionEventAppend.js";

async function main(): Promise<void> {
  const fixture = JSON.parse(readFileSync(0, "utf8")) as {
    grant: Omit<SessionEventGrant, "assertCurrent">;
    root: string;
    args: string[];
    crash?: AppendCheckpoint;
  };
  const temporary = realpathSync(tmpdir());
  if (
    !fixture.root.startsWith(join(temporary, "session-event-357efdab-")) ||
    realpathSync(fixture.root) !== fixture.root
  )
    throw Error("Not a disposable fixture");
  const paths = [
    fixture.grant.vault,
    fixture.grant.writerDirectory,
    fixture.grant.effort.path,
    ...fixture.grant.admittedEvents.map((entry) => entry.path),
  ];
  for (const path of paths) {
    const rel = relative(fixture.root, path);
    if (
      !rel ||
      rel.startsWith("..") ||
      isAbsolute(rel) ||
      realpathSync(path) !== path
    )
      throw Error("Outside fixture");
  }
  await sessionEventAppendCommand({
    authority: {
      withGrant: async (_request, run) =>
        run({
          ...fixture.grant,
          assertCurrent: async () => undefined,
        }),
    },
    clock: () => new Date("2026-12-27T10:30:00Z"),
    checkpoint: async (point) => {
      if (point === fixture.crash) process.kill(process.pid, "SIGKILL");
    },
  }).parseAsync(fixture.args, { from: "user" });
}
void main().catch(() => {
  process.exitCode = 1;
});
