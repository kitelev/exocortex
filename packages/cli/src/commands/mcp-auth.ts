import { Command } from "commander";
import { parsePublicUrl } from "../mcp/oauth/authServer.js";
import { AuthStore, ensureStateDir, ENROLMENT_TTL_MS } from "../mcp/oauth/authState.js";

/**
 * `exocortex mcp-auth` — administration of the OAuth state of
 * `exocortex mcp --http` (req 4153eb29). Enrolment and revocation are local
 * commands, never public endpoints: the TOTP secret is printed once, a passkey
 * is added only through a one-time link valid for ten minutes, and revoke-all
 * stops every access and refresh token at once.
 */

export interface McpAuthIo {
  out: (text: string) => void;
  err: (text: string) => void;
  now?: () => number;
}

/** The `otpauth://` URI an authenticator app reads. */
export function otpauthUri(secret: string, label: string): string {
  const name = encodeURIComponent(`Exocortex:${label}`);
  return `otpauth://totp/${name}?secret=${secret}&issuer=Exocortex&algorithm=SHA1&digits=6&period=30`;
}

function openStore(authState: string | undefined, io: McpAuthIo): AuthStore {
  if (authState === undefined || authState.trim() === "") throw new Error("--auth-state <dir> is required");
  return new AuthStore(ensureStateDir(authState), io.now);
}

/** Create the TOTP secret and print its `otpauth://` URI once; returns the exit code. */
export function totpEnrol(options: { authState?: string; force?: boolean; label?: string }, io: McpAuthIo): number {
  const store = openStore(options.authState, io);
  const secret = store.createTotpSecret(options.force === true);
  io.out(otpauthUri(secret, options.label ?? "mcp") + "\n");
  io.err("Add this URI to your authenticator app now; it is not shown again.\n");
  return 0;
}

/** Create a one-time passkey enrolment link; returns the exit code. */
export function passkeyLink(options: { authState?: string; publicUrl?: string }, io: McpAuthIo): number {
  if (options.publicUrl === undefined || options.publicUrl.trim() === "") throw new Error("--public-url <url> is required");
  const base = parsePublicUrl(options.publicUrl);
  const store = openStore(options.authState, io);
  const { token, expiresAt } = store.createEnrolment();
  // The token rides in the fragment: it never reaches a request line or a log.
  io.out(`${base}/enrol#t=${token}\n`);
  io.err(`Open it on the device that holds the passkey within ${ENROLMENT_TTL_MS / 60_000} minutes (until ${new Date(expiresAt).toISOString()}); it works once.\n`);
  return 0;
}

/** List token families; returns the exit code. */
export function listTokens(options: { authState?: string; json?: boolean }, io: McpAuthIo): number {
  const store = openStore(options.authState, io);
  const families = store.listFamilies();
  if (options.json === true) {
    io.out(JSON.stringify(families, null, 2) + "\n");
    return 0;
  }
  if (families.length === 0) {
    io.out("No tokens.\n");
    return 0;
  }
  for (const family of families) {
    io.out(
      `${family.active ? "active " : "revoked"}  client ${family.client}${family.clientName === null ? "" : ` (${family.clientName})`}  since ${family.createdAt}  last issue ${family.lastIssuedAt}\n`,
    );
  }
  return 0;
}

/** Lift the TOTP lock: failures recorded so far no longer count; returns the exit code. */
export function totpUnlock(options: { authState?: string }, io: McpAuthIo): number {
  const store = openStore(options.authState, io);
  store.unlockTotp();
  io.out("TOTP failures recorded so far no longer count.\n");
  return 0;
}

/** Revoke every access and refresh token; returns the exit code. */
export function revokeAll(options: { authState?: string }, io: McpAuthIo): number {
  const store = openStore(options.authState, io);
  const moment = store.revokeAll();
  io.out(`Every token issued until ${new Date(moment).toISOString()} is revoked.\n`);
  return 0;
}

function run(action: () => number): void {
  try {
    process.exitCode = action();
  } catch (error) {
    process.stderr.write(`exocortex mcp-auth: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}

const processIo: McpAuthIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

export function mcpAuthCommand(): Command {
  const cmd = new Command("mcp-auth").description(
    "Administer the OAuth state of `exocortex mcp --http`: TOTP and passkey enrolment, TOTP unlock, token list, revoke-all (req 4153eb29)",
  );
  cmd
    .command("totp-enrol")
    .description("Create the TOTP secret and print its otpauth:// URI once")
    .requiredOption("--auth-state <dir>", "Owner-only OAuth state directory")
    .option("--force", "Replace an existing secret")
    .option("--label <text>", "Account label shown in the authenticator app", "mcp")
    .action((options: { authState?: string; force?: boolean; label?: string }) => run(() => totpEnrol(options, processIo)));
  cmd
    .command("totp-unlock")
    .description("Lift the TOTP lock that follows a streak of failed codes")
    .requiredOption("--auth-state <dir>", "Owner-only OAuth state directory")
    .action((options: { authState?: string }) => run(() => totpUnlock(options, processIo)));
  cmd
    .command("passkey-link")
    .description("Print a one-time passkey enrolment link valid for 10 minutes")
    .requiredOption("--auth-state <dir>", "Owner-only OAuth state directory")
    .requiredOption("--public-url <url>", "Public base URL the server runs at (an origin, or an origin with a path)")
    .action((options: { authState?: string; publicUrl?: string }) => run(() => passkeyLink(options, processIo)));
  cmd
    .command("tokens")
    .description("List token families (no token values)")
    .requiredOption("--auth-state <dir>", "Owner-only OAuth state directory")
    .option("--json", "Print JSON")
    .action((options: { authState?: string; json?: boolean }) => run(() => listTokens(options, processIo)));
  cmd
    .command("revoke-all")
    .description("Revoke every access and refresh token at once")
    .requiredOption("--auth-state <dir>", "Owner-only OAuth state directory")
    .action((options: { authState?: string }) => run(() => revokeAll(options, processIo)));
  return cmd;
}
