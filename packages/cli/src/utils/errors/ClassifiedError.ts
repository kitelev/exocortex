import { ExitCodes } from "../ExitCodes.js";
import { ErrorCode } from "../../responses/index.js";

/**
 * A plain error that carries its own exit code / error code (bug 71f73c67).
 *
 * `ErrorHandler.handle` classifies a plain `Error` by SUBSTRINGS of its message
 * (`classifyMessage`). A message that embeds user input — a target path, a label —
 * lets that input pick the exit code: `Target file not found: Modified/no.md`
 * exited 8 (`STATE_CONCURRENT_MODIFICATION`), `Transitions/no.md` 6, `transaction/`
 * 7, instead of 3. A refusal whose text interpolates user input throws a subclass
 * of this, and the handler takes the codes from the TYPE, not from the text.
 *
 * ⛤ Deliberately NOT a {@link CLIError}: a `CLIError` is rendered differently
 * (`❌ <Name>: …` + guidance + context in text mode, its own recovery hint in
 * JSON). A classified error keeps the plain-error rendering byte for byte — same
 * `❌ Error: <message>` line, same JSON shape and recovery hint — so the only
 * observable change is the exit code / error code that used to depend on the path.
 */
export abstract class ClassifiedError extends Error {
  abstract readonly exitCode: ExitCodes;
  abstract readonly errorCode: ErrorCode;
}

/**
 * The target of `card` / `resolve-buttons` is missing, is not a file, or is a
 * file the vault loader does not load. Exit 3 / `VALIDATION_FILE_NOT_FOUND`
 * whatever the path says. The message is the one these commands always printed:
 * `Target file not found: <target>` or `Target file not found: <target> (<reason>)`.
 */
export class TargetNotFoundError extends ClassifiedError {
  readonly exitCode = ExitCodes.FILE_NOT_FOUND;
  readonly errorCode = ErrorCode.VALIDATION_FILE_NOT_FOUND;

  constructor(target: string, reason?: string) {
    super(
      reason === undefined
        ? `Target file not found: ${target}`
        : `Target file not found: ${target} (${reason})`,
    );
    this.name = "TargetNotFoundError";
  }
}
