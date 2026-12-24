/**
 * The audience rule of a repository (RFC a9bfd970 §7 L12, RFC daa1988f Ч1
 * «Права», req f4d7a278): the device store may declare the audiences a
 * repository belongs to, and a declared repository is mounted only into a
 * vault — and stored only into the store — of one of them, so work content
 * never lands in a personal vault.
 *
 * The decision is a pure function over plain values: the mount pipeline of
 * the CLI receives it as a port of its context, and a pipeline moved into
 * core (the store's plugin leaf) carries it unchanged.
 */

import { assertRevisionKey } from "./storeTypes";

/** File of the declarations inside the store root. */
export const REPOSITORY_AUDIENCES_FILENAME = "repository-audiences.json";

/**
 * `<host>/<owner>/<repo>`, lower-cased — the key of a declaration. One
 * function for every reader of the rule (mount, preflight, `store fetch`, the
 * store step of a sync): the host drops a trailing dot and the explicit https
 * port, so `https://gl.corp:443/g/r` and `https://gl.corp/g/r` are one
 * repository; another port stays part of the host.
 */
export function repositoryAudienceKey(
  host: string,
  owner: string,
  repo: string,
): string {
  const key = {
    host: host
      .toLowerCase()
      .replace(/\.(?=:|$)/, "")
      .replace(/:443$/, ""),
    owner: owner.toLowerCase(),
    repo: repo.toLowerCase(),
    sha: "0".repeat(40),
  };
  // A bad segment would make a key no mount ever matches.
  assertRevisionKey(key);
  return `${key.host}/${key.owner}/${key.repo}`;
}

/**
 * The key a declaration is written and read under: {@link repositoryAudienceKey}
 * of a repository name that does not end in `.git` (in any case — no mount
 * ever asks for such a name, so a declaration under it would protect nothing
 * and the reader refuses the file). One predicate for both sides, so a writer
 * never stores a key its reader rejects.
 */
export function canonicalDeclarationKey(
  host: string,
  owner: string,
  repo: string,
): string {
  if (/\.git$/i.test(repo)) {
    throw new Error(
      `store: "${owner}/${repo}" names a repository with a .git suffix — declare it by its name, without the suffix`,
    );
  }
  return repositoryAudienceKey(host, owner, repo);
}

/** A repository declared for audiences that exclude the vault or store asked. */
export class RepositoryAudienceError extends Error {
  constructor(
    readonly repository: string,
    readonly allowed: readonly string[],
    /** Audience of the vault or the store; `null` — a vault outside the store. */
    readonly audience: string | null,
    /** The vault a mount goes into; absent — storing into a store. */
    readonly vault?: string,
    /** Why the vault has no audience when the registry could not be read. */
    readonly registryProblem?: string,
  ) {
    const declared = `${repository} is declared for audience${allowed.length === 1 ? "" : "s"} ${allowed.map((a) => `"${a}"`).join(", ")}`;
    super(
      vault === undefined
        ? `store: ${declared} — refused for the "${String(audience)}" store: a declared repository is stored only under one of its audiences`
        : audience === null && registryProblem !== undefined
          ? `store: ${declared}; the device store registry cannot be read (${registryProblem}), so the vault ${vault} has no audience and cannot mount it — fix the registry first`
          : audience === null
          ? `store: ${declared}; the vault ${vault} is not registered in the device store, so it cannot mount it — register the vault: \`exocortex-cli store bind --vault ${vault} --audience <name>\``
          : `store: ${declared}; the vault ${vault} is registered with audience "${audience}" — refused: a declared repository is mounted only into a vault of one of its audiences`,
    );
    this.name = "RepositoryAudienceError";
  }
}

/** The declarations file exists but cannot be read — every check refuses. */
export class RepositoryAudiencesUnreadableError extends Error {
  constructor(
    readonly file: string,
    reason: string,
  ) {
    super(
      `store: repository audiences ${file} cannot be read (${reason}) — nothing is mounted or stored until it is fixed; removing the file lifts EVERY declaration`,
    );
    this.name = "RepositoryAudiencesUnreadableError";
  }
}

/**
 * Throw {@link RepositoryAudienceError} unless `audience` may hold the
 * repository: an undeclared repository (`allowed === null`) is unrestricted;
 * a declared one needs an audience that is one of its own — a vault outside
 * the store has none.
 */
export function checkRepositoryAudience(params: {
  repository: string;
  allowed: readonly string[] | null;
  audience: string | null;
  vault?: string;
  /** The registry could not be read (the vault's audience is unknown, not absent). */
  registryProblem?: string;
}): void {
  const { allowed, audience } = params;
  if (allowed === null) return;
  if (audience !== null && allowed.includes(audience)) return;
  throw new RepositoryAudienceError(
    params.repository,
    allowed,
    audience,
    params.vault,
    params.registryProblem,
  );
}
