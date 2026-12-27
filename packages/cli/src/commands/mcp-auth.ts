import { Command } from "commander";
import { parsePublicUrl } from "../mcp/oauth/authServer.js";
import { AuthStore, ensureStateDir, ENROLMENT_TTL_MS, STATE_FILES } from "../mcp/oauth/authState.js";

/**
 * `exocortex mcp-auth` — administration of the OAuth state of
 * `exocortex mcp --http` (req 4153eb29). Enrolment and revocation are local
 * commands, never public endpoints: the TOTP secret is printed once, a passkey
 * is added only through a one-time link valid for ten minutes, and revoke-all
 * stops every access and refresh token at once.
 *
 * With an access policy (req bea88451) a passkey and the TOTP secret belong to
 * an owner (`--owner`, the legacy owner by default), `access` prints the
 * effective policy, and `tokens` names the owner and profile of each family.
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

/**
 * The owner a new credential is enrolled for: `--owner` when the access policy
 * names it, else the legacy owner; none without a policy (the records of req 4153eb29).
 */
function enrolmentOwner(store: AuthStore, owner: string | undefined): string | undefined {
  const policy = store.policy();
  if (owner === undefined) return policy.legacy?.owner;
  if (!policy.explicit) throw new Error(`--owner needs an access policy: ${STATE_FILES.access} in the auth state`);
  if (!Object.prototype.hasOwnProperty.call(policy.owners, owner)) {
    throw new Error(`unknown owner "${owner}"; ${STATE_FILES.access} names ${Object.keys(policy.owners).join(", ")}`);
  }
  return owner;
}

/** Create the TOTP secret and print its `otpauth://` URI once; returns the exit code. */
export function totpEnrol(options: { authState?: string; force?: boolean; label?: string; owner?: string }, io: McpAuthIo): number {
  const store = openStore(options.authState, io);
  const secret = store.createTotpSecret(options.force === true, enrolmentOwner(store, options.owner));
  io.out(otpauthUri(secret, options.label ?? "mcp") + "\n");
  io.err("Add this URI to your authenticator app now; it is not shown again.\n");
  return 0;
}

/** Create a one-time passkey enrolment link; returns the exit code. */
export function passkeyLink(options: { authState?: string; publicUrl?: string; owner?: string }, io: McpAuthIo): number {
  if (options.publicUrl === undefined || options.publicUrl.trim() === "") throw new Error("--public-url <url> is required");
  const base = parsePublicUrl(options.publicUrl);
  const store = openStore(options.authState, io);
  const { token, expiresAt } = store.createEnrolment(enrolmentOwner(store, options.owner));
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
    const identity = family.owner === null && family.profile === null ? "" : `  owner ${family.owner ?? "-"}  profile ${family.profile ?? "-"}`;
    io.out(
      `${family.active ? "active " : "revoked"}  client ${family.client}${family.clientName === null ? "" : ` (${family.clientName})`}  since ${family.createdAt}  last issue ${family.lastIssuedAt}${identity}\n`,
    );
  }
  return 0;
}

/** Print the effective access policy (req bea88451); exit 1 with the reason when access.json is refused. */
export function showAccess(options: { authState?: string; json?: boolean }, io: McpAuthIo): number {
  const store = openStore(options.authState, io);
  let policy;
  try {
    policy = store.policy();
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (options.json === true) {
    io.out(JSON.stringify(policy, null, 2) + "\n");
    return 0;
  }
  if (!policy.explicit || policy.legacy === null) {
    io.out(`No ${STATE_FILES.access}: one owner, the legacy address only (no /p/<profile> paths).\n`);
    return 0;
  }
  for (const [id, owner] of Object.entries(policy.owners)) io.out(`owner    ${id}  ${owner.name}\n`);
  for (const [name, profile] of Object.entries(policy.profiles)) {
    io.out(`profile  ${name}  ${profile.sensitive ? "sensitive (24 h)" : "not sensitive"}  owners ${profile.owners.join(", ")}\n`);
  }
  io.out(`legacy   owner ${policy.legacy.owner}  profile ${policy.legacy.profile}\n`);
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
    "Administer the OAuth state of `exocortex mcp --http`: TOTP and passkey enrolment, TOTP unlock, token list, access policy, revoke-all (req 4153eb29, bea88451)",
  );
  cmd
    .command("totp-enrol")
    .description("Create the TOTP secret and print its otpauth:// URI once")
    .requiredOption("--auth-state <dir>", "Owner-only OAuth state directory")
    .option("--force", "Replace an existing secret")
    .option("--label <text>", "Account label shown in the authenticator app", "mcp")
    .option("--owner <id>", "Owner of the secret, named in access.json (default: the legacy owner)")
    .action((options: { authState?: string; force?: boolean; label?: string; owner?: string }) => run(() => totpEnrol(options, processIo)));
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
    .option("--owner <id>", "Owner of the passkey, named in access.json (default: the legacy owner)")
    .action((options: { authState?: string; publicUrl?: string; owner?: string }) => run(() => passkeyLink(options, processIo)));
  cmd
    .command("tokens")
    .description("List token families (no token values)")
    .requiredOption("--auth-state <dir>", "Owner-only OAuth state directory")
    .option("--json", "Print JSON")
    .action((options: { authState?: string; json?: boolean }) => run(() => listTokens(options, processIo)));
  cmd
    .command("access")
    .description("Print the effective access policy (owners, profiles, legacy pair) or why access.json is refused")
    .requiredOption("--auth-state <dir>", "Owner-only OAuth state directory")
    .option("--json", "Print JSON")
    .action((options: { authState?: string; json?: boolean }) => run(() => showAccess(options, processIo)));
  cmd
    .command("revoke-all")
    .description("Revoke every access and refresh token at once")
    .requiredOption("--auth-state <dir>", "Owner-only OAuth state directory")
    .action((options: { authState?: string }) => run(() => revokeAll(options, processIo)));
  return cmd;
}
