import { ExitCodes } from "../ExitCodes.js";
import { CLIError } from "./CLIError.js";
import { ErrorCode } from "../../responses/index.js";

/**
 * req f719510f — `create` (and every item of `create-batch`) would land the new
 * asset in the `01 Inbox/` fail-open although its class demonstrably has a home
 * elsewhere: neither the `exo__Asset_isDefinedBy` ontology folder (priority 1)
 * nor a same-anchor sibling (priority 2) gave a folder. Nothing was written.
 *
 * The message starts with the stable ASCII prefix `CO_LOCATION_FAIL_OPEN_REFUSED:`
 * (scripts and the published-bundle grep key on it), lists the class's homes
 * with their sibling counts and anchors, and names `--allow-inbox`. `format()`
 * prints it as-is — the message already says what to do, and `create-batch`
 * reports the same text per item.
 */
export class InboxFailOpenRefusedError extends CLIError {
  readonly exitCode = ExitCodes.INVALID_ARGUMENTS;
  readonly errorCode = ErrorCode.VALIDATION_INVALID_ARGUMENTS;
  readonly guidance =
    "Set exo__Asset_isDefinedBy to the anchor of the intended home, or pass --allow-inbox to write into 01 Inbox/ anyway";

  constructor(message: string, context?: Record<string, unknown>) {
    super(message, context, {
      message:
        "Set exo__Asset_isDefinedBy to the anchor of the intended home, or pass --allow-inbox",
    });
  }

  override format(): string {
    return this.message;
  }
}
