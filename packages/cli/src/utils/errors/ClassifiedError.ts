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
 * observable change is the exit code / error code that used to depend on the input.
 * No subclass sets `name`: the stack printed under DEBUG keeps its `Error: …` line.
 *
 * ⛔ Each subclass's codes are the ones `classifyMessage` gives its message with a
 * NEUTRAL input — one carrying none of the classifier's words (`transition`,
 * `transaction`, `concurrent`, `modified`, `not found`, `ENOENT`, `EACCES`,
 * `permission denied`, `Invalid`, `outside vault`, `Not a`) — so for such input nothing
 * changes at all. Input carrying ANY of them now gets the code of the refusal, not of the
 * word (e.g. `--body-chars "not found"`: 3 before, 2 now).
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
  }
}

/**
 * The target of `card` / `resolve-buttons` resolves outside the vault. Exit 1 /
 * `INTERNAL_UNKNOWN` — what this refusal always gave for a neutral path (sealed
 * reference `refusal-target-outside--*`), now whatever the target or the vault path
 * says (`../Modified/x.md` exited 8, a vault under `transaction-…/` 7).
 */
export class TargetOutsideVaultError extends ClassifiedError {
  readonly exitCode = ExitCodes.GENERAL_ERROR;
  readonly errorCode = ErrorCode.INTERNAL_UNKNOWN;

  constructor(target: string, vault: string) {
    super(`Target is outside the vault: ${target} (vault: ${vault})`);
  }
}

/**
 * An option value is refused (`card --body-chars`). Exit 2 /
 * `VALIDATION_INVALID_ARGUMENTS` whatever the value is: `--body-chars transition`
 * exited 6 and `--body-chars modified` 8. The caller passes the whole message.
 */
export class InvalidOptionValueError extends ClassifiedError {
  readonly exitCode = ExitCodes.INVALID_ARGUMENTS;
  readonly errorCode = ErrorCode.VALIDATION_INVALID_ARGUMENTS;
}

/**
 * `card <uid>`: the uid is declared by more than one file. Exit 1 /
 * `INTERNAL_UNKNOWN` whatever the files are called — a duplicate at
 * `Modified/a.md` exited 8.
 */
export class DuplicateAssetUidError extends ClassifiedError {
  readonly exitCode = ExitCodes.GENERAL_ERROR;
  readonly errorCode = ErrorCode.INTERNAL_UNKNOWN;

  constructor(uid: string, paths: string[]) {
    super(
      `exo__Asset_uid ${uid} is declared by ${paths.length} files: ${[...paths].sort().join(", ")}`,
    );
  }
}
