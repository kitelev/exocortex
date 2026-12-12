/**
 * Bug 71f73c67 — a `ClassifiedError` takes its exit code / error code from its TYPE, while
 * every plain `Error` keeps the substring classification it had (byte for byte).
 *
 * Axes:
 * - `K*`  — one per branch of `classifyMessage`, on a message WITHOUT user input, through
 *           `ErrorHandler.handle` (exit code) and in JSON (error code). The codes are
 *           literals: they are what the classifier returned before the fix.
 * - `P*`  — the classifier's precedence on messages carrying two trigger words (unchanged).
 * - `T*`  — `TargetNotFoundError`: exit 3 / `VALIDATION_FILE_NOT_FOUND` whatever the path,
 *           and rendered exactly like a plain error with the same message.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { ErrorHandler, classifyMessage } from "../../../src/utils/ErrorHandler";
import { TargetNotFoundError, ClassifiedError } from "../../../src/utils/errors/index";

const REQ = "@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652";

interface Handled {
  exit: number | undefined;
  stdout: string;
  stderr: string;
}

function handle(error: Error, format: "text" | "json"): Handled {
  let stdout = "";
  let stderr = "";
  let exit: number | undefined;
  const spies = [
    jest.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      stdout += `${a.join(" ")}\n`;
    }),
    jest.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      stderr += `${a.join(" ")}\n`;
    }),
    jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exit = code;
      throw new Error("__exit__");
    }) as never),
  ];
  ErrorHandler.setFormat(format);
  try {
    ErrorHandler.handle(error);
  } catch (e) {
    if ((e as Error).message !== "__exit__") throw e;
  } finally {
    for (const s of spies) s.mockRestore();
    ErrorHandler.setFormat("text");
  }
  return { exit, stdout, stderr };
}

const jsonCode = (h: Handled): string =>
  (JSON.parse(h.stdout) as { error: { code: string } }).error.code;

/**
 * `ErrorHandler` prints the stack under `DEBUG` / `NODE_ENV=development`; every axis here
 * compares rendered output, so both are pinned off for the whole file (review LOW).
 */
const savedDebug = process.env.DEBUG;
const savedEnv = process.env.NODE_ENV;
beforeEach(() => {
  delete process.env.DEBUG;
  process.env.NODE_ENV = "test";
});
afterEach(() => {
  if (savedDebug !== undefined) process.env.DEBUG = savedDebug;
  else delete process.env.DEBUG;
  if (savedEnv !== undefined) process.env.NODE_ENV = savedEnv;
  else delete process.env.NODE_ENV;
});

describe(`${REQ} plain errors keep the substring classification (bug 71f73c67)`, () => {

  const BRANCHES: Array<[string, string, number, string]> = [
    ["K1 transition", "Invalid state transition from Done", 6, "STATE_INVALID_TRANSITION"],
    ["K2 transaction", "Transaction failed: rollback", 7, "INTERNAL_TRANSACTION_FAILED"],
    ["K3 concurrent", "Concurrent write detected", 8, "STATE_CONCURRENT_MODIFICATION"],
    ["K4 modified", "File was modified during the write", 8, "STATE_CONCURRENT_MODIFICATION"],
    ["K5 not found", "Something not found", 3, "VALIDATION_FILE_NOT_FOUND"],
    ["K6 ENOENT", "ENOENT: no such file or directory", 3, "VALIDATION_FILE_NOT_FOUND"],
    ["K7 EACCES", "EACCES: access refused", 4, "PERMISSION_DENIED"],
    ["K8 permission denied", "write: permission denied", 4, "PERMISSION_DENIED"],
    ["K9 Invalid", "Invalid --limit", 2, "VALIDATION_INVALID_ARGUMENTS"],
    ["K10 outside vault", "Path is outside vault root", 2, "VALIDATION_INVALID_ARGUMENTS"],
    ["K11 Not a", "Not a directory", 2, "VALIDATION_INVALID_ARGUMENTS"],
    ["K12 generic", "Something else went wrong", 1, "INTERNAL_UNKNOWN"],
  ];

  for (const [axis, message, exit, code] of BRANCHES) {
    it(`${REQ} ${axis}: exit ${exit} in text and JSON, ${code}`, () => {
      expect(classifyMessage(message).exitCode).toBe(exit);
      expect(handle(new Error(message), "text").exit).toBe(exit);
      const j = handle(new Error(message), "json");
      expect(j.exit).toBe(exit);
      expect(jsonCode(j)).toBe(code);
    });
  }

  const PRECEDENCE: Array<[string, string, number]> = [
    ["P1 transition beats not found", "Transition target not found", 6],
    ["P2 transaction beats modified", "Transaction aborted: file modified", 7],
    ["P3 modified beats not found", "Modified file not found", 8],
    ["P4 not found beats Invalid", "Invalid ref: not found", 3],
  ];
  for (const [axis, message, exit] of PRECEDENCE) {
    it(`${REQ} ${axis}: exit ${exit}`, () => {
      expect(handle(new Error(message), "text").exit).toBe(exit);
    });
  }
});

describe(`${REQ} TargetNotFoundError takes its codes from the type (bug 71f73c67)`, () => {
  const TARGETS = [
    "plain/no.md",
    "Modified/no.md",
    "Transitions/no.md",
    "transaction/no.md",
    "concurrent/no.md",
    "a modified/Invalid transition/x.md",
  ];

  for (const target of TARGETS) {
    for (const reason of [undefined, "not a file"]) {
      const label = `${target}${reason === undefined ? "" : ` (${reason})`}`;

      it(`${REQ} T1 ${label}: exit 3, VALIDATION_FILE_NOT_FOUND`, () => {
        const e = new TargetNotFoundError(target, reason);
        expect(e).toBeInstanceOf(ClassifiedError);
        expect(handle(e, "text").exit).toBe(3);
        const j = handle(new TargetNotFoundError(target, reason), "json");
        expect(j.exit).toBe(3);
        expect(jsonCode(j)).toBe("VALIDATION_FILE_NOT_FOUND");
      });

      it(`${REQ} T2 ${label}: the message is the refusal these commands always printed`, () => {
        expect(new TargetNotFoundError(target, reason).message).toBe(
          `Target file not found: ${label}`,
        );
      });
    }
  }

  // Rendering = that of a plain Error with the same message; for a path WITHOUT trigger
  // words the plain error is classified 3 too, so the whole output must be identical.
  for (const format of ["text", "json"] as const) {
    it(`${REQ} T3 ${format}: rendered byte for byte like the plain error it replaces`, () => {
      const typed = handle(new TargetNotFoundError("plain/no.md", "not a file"), format);
      const plain = handle(new Error("Target file not found: plain/no.md (not a file)"), format);
      expect(typed).toEqual(plain);
    });
  }
});
