import { Command } from "commander";
import { resolve, relative, isAbsolute, sep as pathSep } from "path";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { FrontmatterService } from "@kitelev/exocortex-core";
import { NodeFsAdapter } from "../adapters/NodeFsAdapter.js";
import { WikilinkValidator } from "../services/WikilinkValidator.js";
import { ErrorHandler } from "../utils/ErrorHandler.js";
import { guardStdioAgainstClosedReader } from "../utils/stdioClosedReader.js";
import { VaultNotFoundError } from "../utils/errors/index.js";
import {
  DEFAULT_TIMEZONE,
  UPDATED_AT_KEY,
  stampTimestamp,
} from "./propertyMutationShared.js";
import { assertNoFrontmatterCopy } from "./bodyFrontmatterGuard.js";

interface SetBodyOptions {
  vault: string;
  body?: string;
  bodyFile?: string;
  dryRun?: boolean;
  timezone?: string;
  frozenClock?: string;
  skipWikilinkValidation?: boolean;
}

/** Read the whole of stdin as a string (for `--body -`). */
function readStdin(timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      rejectPromise(new Error(`Timed out reading body from stdin after ${timeoutMs}ms`));
    }, timeoutMs);
    process.stdin.on("data", (c) => chunks.push(Buffer.from(c)));
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolvePromise(Buffer.concat(chunks).toString("utf-8"));
    });
    process.stdin.on("error", (e) => {
      clearTimeout(timer);
      rejectPromise(e);
    });
  });
}

/**
 * Where the body text came from. Returned ALONGSIDE the text because the caller
 * must treat the three sources differently and cannot re-derive this safely:
 * only the `inline` form needs `\n` escapes expanded (issue #2288), and doing it
 * to the other two silently CORRUPTS prose — see the call site.
 */
type BodySource = "file" | "stdin" | "inline";

/**
 * Resolve the new body content from `--body-file` / `--body` / `--body -`
 * (stdin). `--body-file` takes precedence. Returns undefined when neither is
 * given (the caller rejects that).
 */
async function resolveNewBody(
  options: SetBodyOptions,
): Promise<{ text: string; source: BodySource } | undefined> {
  if (options.bodyFile) {
    if (!existsSync(options.bodyFile)) {
      throw new Error(`Body file not found: ${options.bodyFile}`);
    }
    return { text: readFileSync(options.bodyFile, "utf-8"), source: "file" };
  }
  if (options.body === "-") {
    return { text: await readStdin(30_000), source: "stdin" };
  }
  if (options.body !== undefined) {
    return { text: options.body, source: "inline" };
  }
  return undefined;
}

/**
 * `set-body <path>` — OVERWRITE the markdown BODY (everything after the
 * frontmatter block) of an existing vault asset, leaving the frontmatter block
 * byte-identical EXCEPT bumping `exo__Asset_updatedAt` — and only when the body
 * actually changed: a byte-identical body is a no-op (nothing written, no bump,
 * ticket 6ffac10e). The dogfood body-rewrite
 * path (issue #3943): closes the gap where a body rewrite required a raw
 * `backup → rm → Write` (bypassing the PreToolUse hook-coverage + SHACL floor,
 * and — since the 2026-07-26 dogfood-cli-mutation hardening — needing an audited
 * sentinel window for CLI-creatable instance classes). Complements
 * `set-property` (#3795, frontmatter mutation) and `create --body-file` (#3744,
 * body on a NEW asset).
 *
 * Guards mirror `set-property`: refuses a target outside the vault, refuses a
 * non-asset (no `exo__Asset_uid`), and validates wikilinks in the NEW body
 * (the CLI/Bash write bypasses the validate-wikilinks hook) — an invalid
 * `[[uuid]]` is rejected fail-loud with the file left byte-unchanged.
 */
export function setBodyCommand(): Command {
  return new Command("set-body")
    .description(
      "Overwrite the markdown BODY of an existing vault asset (frontmatter untouched, exo__Asset_updatedAt bumped only when the body actually changed — a byte-identical body is a no-op, new-body wikilinks validated). The dogfood body-rewrite path — no raw backup→rm→Write. Issue #3943.",
    )
    .argument("<path>", "Vault-relative path to the asset to rewrite")
    .option("--vault <path>", "Path to Obsidian vault", process.cwd())
    .option("--body-file <path>", "Read the new body from a file")
    .option("--body <text>", "New body text ('-' reads from stdin)")
    .option(
      "--timezone <tz>",
      "Timezone for the exo__Asset_updatedAt bump (defaults to Asia/Almaty)",
    )
    .option(
      "--frozen-clock <iso>",
      "Freeze the updatedAt clock to an ISO timestamp for test/replay",
    )
    .option("--dry-run", "Preview the resulting content without writing")
    .option(
      "--skip-wikilink-validation",
      "Skip wikilink existence validation for the new body",
    )
    .action(async (pathArg: string, options: SetBodyOptions) => {
      // ⛔ FIRST statement of the action, and load-bearing for the fix below: once
      // the success path stops calling process.exit(0), the process lives long
      // enough for a reader that left early (`--dry-run | less`, quit with `q`) to
      // deliver EPIPE as an unhandled 'error' event — an uncaught exception, rc=1.
      // Measured: origin/main rc=0 5/5, the exit-less fix WITHOUT this guard rc=1
      // 5/5, on the same `| head -c 200` invocation.
      guardStdioAgainstClosedReader();
      try {
        const vaultPath = resolve(options.vault);
        if (!existsSync(vaultPath)) {
          throw new VaultNotFoundError(vaultPath);
        }

        // Resolve + guard the target path (must be inside the vault). Mirrors
        // set-property / apply's vault-relative canonicalisation (#3788).
        const targetPath = resolve(vaultPath, pathArg);
        const vaultRelative = relative(vaultPath, targetPath);
        if (
          vaultRelative === ".." ||
          vaultRelative.startsWith(`..${pathSep}`) ||
          isAbsolute(vaultRelative)
        ) {
          throw new Error(
            `Target is outside the vault: ${pathArg} (vault: ${vaultPath})`,
          );
        }

        if (options.bodyFile === undefined && options.body === undefined) {
          throw new Error(
            "Provide the new body via --body-file <path>, --body <text>, or --body - (stdin).",
          );
        }

        // Read directly and surface a friendly not-found on ENOENT (avoids an
        // existsSync check-then-read race, #3907; mirrors set-property).
        let original: string;
        try {
          original = readFileSync(targetPath, "utf-8");
        } catch (readError) {
          if ((readError as NodeJS.ErrnoException).code === "ENOENT") {
            throw new Error(`Target file not found: ${pathArg}`);
          }
          throw readError;
        }

        // Only mutate a real asset (has an exo__Asset_uid). Refuse a bare
        // markdown file so set-body never silently rewrites a non-asset.
        if (!/^\s*exo__Asset_uid:/m.test(original)) {
          throw new Error(
            `Not a vault asset (no exo__Asset_uid): ${vaultRelative}. set-body only rewrites existing assets.`,
          );
        }

        // The frontmatter block MUST exist (guaranteed by the uid check above).
        const fm = new FrontmatterService();
        const leading = FrontmatterService.leadingBlock(original);
        if (!leading) {
          throw new Error(
            `No frontmatter block found in ${vaultRelative}; set-body preserves the frontmatter and only rewrites the body.`,
          );
        }
        // The block's ACTUAL bytes, not a reconstruction (#4469). This used to
        // read `` `---\n${parse(original).content}\n---` `` with the comment
        // "byte-identical to FRONTMATTER_REGEX's match" — true only while
        // `FrontmatterService` refused anything but LF fences and no BOM. #4469
        // widened `parse()` onto the shared predicate, which turned that
        // reconstruction from dead-but-harmless into live corruption: measured
        // on a lone-CR asset it emitted `---\n…\rkeep__me…\n---` (one file, two
        // line-ending styles inside one block) and on a 2-BOM asset it dropped
        // the mark entirely.
        const { text: frontmatterBlock, eol } = leading;

        // Resolve the new body. `\n` escapes are expanded ONLY for the inline
        // `--body "a\nb"` form, which is what issue #2288 asked for: a single shell
        // argument has no way to carry a real newline.
        //
        // ⛔ NOT for --body-file or stdin. Those already carry real newlines, so any
        // backslash-n in them is text the author typed — a regex in prose, a Windows
        // path. Expanding it silently CORRUPTS the document and nothing reports it:
        // measured on a 2-line body containing `\n` and `C:\new`, the write produced
        // 4 lines and 0 backslashes. This code expanded unconditionally because the
        // call site could not see the source; the resolver now returns it.
        const resolved = await resolveNewBody(options);
        let newBody = resolved?.text ?? "";
        if (resolved?.source === "inline") {
          newBody = newBody.replace(/\\n/g, "\n");
        }

        // REFUSE a body that leads with a COPY of a frontmatter block (ticket
        // e6abe049): set-body preserves the file's OWN frontmatter, so such a
        // body would be stored as text and leave the asset carrying two blocks —
        // exactly how the program hub 31c2bdee acquired a stale 16-line duplicate.
        // Applies to ALL three sources (--body-file / --body / stdin): the
        // mistake is in the CONTENT, not in how it was delivered.
        assertNoFrontmatterCopy(newBody, "set-body");

        // Validate wikilinks in the NEW body (the CLI/Bash write bypasses the
        // PreToolUse validate-wikilinks hook — validate here like create /
        // set-property). An invalid [[uuid]] throws → file untouched.
        if (!options.skipWikilinkValidation) {
          const validator = new WikilinkValidator(new NodeFsAdapter(vaultPath));
          // Ticket 75d0867d: a `[[…]]` in code or a comment is not a link.
          await validator.validateBody(newBody);
        }

        // Rebuild content: original frontmatter block + a single newline + the
        // new body (ensure a trailing newline for a non-empty body). Then, if
        // anything changed, bump exo__Asset_updatedAt — updateProperty re-matches ONLY the frontmatter
        // block, leaving the just-written body intact.
        // ⛔ The trailing terminator is the FILE's, not a bare `\n` (#4469). On a
        // CRLF or lone-CR asset the hardcoded LF was the single foreign line
        // ending in the whole file — a mixed-EOL file introduced by the very
        // write that preserves the block's own endings everywhere else.
        // Measured on the dist before this line changed: CRLF file → crlf=5,
        // lf=1 (tail `---\r\nnew body\n`); lone-CR → cr=5, lf=1.
        // A body that ALREADY ends in a terminator of any of the three forms is
        // left alone rather than given a second one; for an LF file both
        // branches are byte-identical to the previous behaviour.
        const bodyPart =
          newBody.length > 0
            ? /(?:\r\n|\r|\n)$/.test(newBody)
              ? newBody
              : `${newBody}${eol}`
            : "";
        // The separator between the block and the body is the FILE's own line
        // ending (#4469) — a bare `\n` here is what put a lone LF straight after
        // a CRLF closing fence.
        const rebuilt = `${frontmatterBlock}${eol}${bodyPart}`;

        // A no-op (the rebuilt content is byte-identical to the file — same body
        // INCLUDING the trailing newline set-body itself writes) is NOT a
        // modification: nothing is written and exo__Asset_updatedAt is left
        // untouched — the same semantics as `remove-property` of an absent key,
        // set-property and the executor's stampUpdatedAt (ticket 6ffac10e).
        // Compared against ORIGINAL, before the stamp: the stamp always differs.
        const changed = rebuilt !== original;
        let updated = rebuilt;
        let updatedAt: string | undefined;
        if (changed) {
          const now = options.frozenClock
            ? new Date(options.frozenClock)
            : new Date();
          const timezone = options.timezone ?? DEFAULT_TIMEZONE;
          updatedAt = stampTimestamp(now, timezone);
          updated = fm.updateProperty(rebuilt, UPDATED_AT_KEY, updatedAt);
        }

        if (options.dryRun) {
          process.stderr.write(
            `--- DRY RUN PREVIEW ---\n${updated}\n--- END PREVIEW ---\n`,
          );
        } else if (changed) {
          writeFileSync(targetPath, updated, "utf-8");
        }
        if (!changed) {
          process.stderr.write(
            "ℹ no change: the body is byte-identical — exo__Asset_updatedAt untouched\n",
          );
        }

        // `changed` + the OPTIONAL `updatedAt` mirror remove-property's echo: on
        // a no-op there is no stamp to report, so the field is omitted.
        const output = {
          path: vaultRelative,
          changed,
          ...(updatedAt ? { updatedAt } : {}),
          // ⛔ Buffer.byteLength, NOT String.length. `.length` counts UTF-16 code
          // units, and the field is named bodyBytes — on Cyrillic prose the two
          // disagree by ~1.5x (measured: a 31,007-byte body reported as 19,980).
          // The failure is silent and reads as data loss: an operator who checks
          // the echo against the file size concludes half the body did not arrive
          // and re-runs a write that was already correct.
          bodyBytes: Buffer.byteLength(bodyPart, "utf8"),
        };
        process.stdout.write(JSON.stringify(output) + "\n");

        // ⛔ NO process.exit(0) here — the process must end naturally so stderr
        // DRAINS. `process.exit` does not wait for an asynchronous write to
        // flush, and stderr is asynchronous whenever it is a PIPE — which is how
        // a preview is read in practice (`set-body … --dry-run | less`, or any
        // capture by a wrapper/agent). Measured on the built bundle with a
        // 300 KiB body (issue #4436):
        //     stderr → FILE   605 709 bytes arrived
        //     stderr → PIPE    65 536 bytes  (89.2 % silently lost, tail gone)
        // `--dry-run` exists to be READ BEFORE APPLYING, so a truncated preview
        // is a decision surface that lies: the operator sees a document ending
        // where the buffer ended and concludes the body is shorter than it is
        // (dry-run-preview-not-real-output). The stdout echo is ~120 bytes of
        // JSON and can never truncate, which is why this stayed invisible — the
        // obvious channel is safe and the truncating one is the diagnostic one.
        // Nothing here holds the event loop open (the file I/O is synchronous
        // and the wikilink validation has already been awaited), so falling off
        // the end of the action is both sufficient and correct. Same fix as
        // get-body in #4434.
        // ⛔ The exit code stays 0 ONLY because the action installs
        // guardStdioAgainstClosedReader() first. Without the exit, a reader that
        // left early delivers EPIPE as an unhandled 'error' event — rc=1 plus a
        // stack trace. Measured on the same `| head -c 200` invocation:
        // origin/main rc=0 5/5, this fix WITHOUT the guard rc=1 5/5, with it
        // rc=0. Locked by axis S7; round-1 review found this by running it, and
        // an earlier draft of this comment claimed "the exit code stays 0"
        // unconditionally, which was false for exactly that input.
        // Locked by the real-pipe axis in set-body-4436-pipe.harness.ts — the
        // jest axes CANNOT see this: they mock process.stderr.write and
        // process.exit, so no pipe and no flush is ever exercised
        // (integration-test-revert-verify §A66 — the axes judge an intermediate
        // record, the product is the DELIVERED preview).
      } catch (error) {
        ErrorHandler.handle(error as Error);
      }
    });
}
