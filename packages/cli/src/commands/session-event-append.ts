import { Command } from "commander";
import {
  appendSessionEvent,
  SessionEventRefusal,
  type AppendOptions,
  type SessionEventAuthority,
  type SessionEventRequest,
  type SessionEventReceipt,
} from "../services/SessionEventAppend.js";

export interface SessionEventCommandDependencies extends AppendOptions {
  /** Internal trusted host port, never a command flag or environment setting. */
  authority?: SessionEventAuthority;
  output?: (receipt: SessionEventReceipt) => void;
  failure?: (code: SessionEventRefusal["code"]) => void;
}
/** req 357efdab partial local implementation; no default live authority. */
export function sessionEventAppendCommand(
  deps: SessionEventCommandDependencies = {},
): Command {
  return new Command("session-event-append")
    .description(
      "Append an immutable session event (requires an independently admitted local host; disabled by default)",
    )
    .requiredOption("--kind <kind>", "start or end")
    .requiredOption("--effort <uid>", "Exact effort UID")
    .requiredOption(
      "--request-id <uid>",
      "Stable producer request UID, reused on retries",
    )
    .requiredOption(
      "--effective-at <timestamp>",
      "Explicit timezone-qualified effective timestamp",
    )
    .option("--start <uid>", "Exact start event UID, required for end only")
    .action(async (request: SessionEventRequest) => {
      try {
        const result = await appendSessionEvent(request, deps.authority, deps);
        if (deps.output) deps.output(result);
        else process.stdout.write(JSON.stringify(result) + "\n");
      } catch (error) {
        const code =
          error instanceof SessionEventRefusal
            ? error.code
            : "recovery-required";
        if (deps.failure) deps.failure(code);
        else {
          process.stderr.write(`session-event-append: ${code}\n`);
          process.exitCode = 1;
        }
      }
    });
}
