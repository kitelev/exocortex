/**
 * Access policy of `exocortex mcp --http` (req bea88451): who may sign in and
 * which profiles there are.
 *
 * The policy is `access.json` in the auth-state directory, written by the
 * administrator. It never lives in the served vault: whatever can write the
 * vault must not be able to grant itself access. It names
 *
 * - the owners (`id` → display name),
 * - the profiles (`name` → the owners admitted to it and whether it is sensitive),
 * - the legacy pair: the owner and the profile that records written before
 *   owners existed belong to, and that the addresses without `/p/` serve.
 *
 * The file is validated strictly; anything unexpected refuses the whole policy
 * (the caller fails closed). Without the file the policy is implicit: one
 * unnamed owner, only the legacy realm, no profile paths — the behaviour of
 * req 4153eb29.
 */

/** File name of the policy inside the auth-state directory. */
export const ACCESS_POLICY_FILE = "access.json";

/** The only version of the policy format. */
export const ACCESS_POLICY_VERSION = 1;

/** An owner id or a profile name: 1–32 lower-case letters, digits and `-`, starting with a letter or digit. */
export const POLICY_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface PolicyOwner {
  name: string;
}

export interface PolicyProfile {
  owners: string[];
  sensitive: boolean;
}

export interface AccessPolicy {
  /** `false` when no access.json exists: the implicit policy of req 4153eb29. */
  explicit: boolean;
  owners: Record<string, PolicyOwner>;
  profiles: Record<string, PolicyProfile>;
  /** The legacy owner and profile; `null` under the implicit policy. */
  legacy: { owner: string; profile: string } | null;
}

/** The policy without access.json: one unnamed owner, the legacy realm only. */
export const IMPLICIT_POLICY: AccessPolicy = Object.freeze({
  explicit: false,
  owners: Object.freeze({}) as Record<string, PolicyOwner>,
  profiles: Object.freeze({}) as Record<string, PolicyProfile>,
  legacy: null,
}) as AccessPolicy;

/** A policy file the server refuses to use. */
export class AccessPolicyError extends Error {
  constructor(message: string) {
    super(`access.json is refused: ${message}`);
    this.name = "AccessPolicyError";
  }
}

const own = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

/**
 * A key that appears twice in one object of `text` (valid JSON). JSON.parse keeps
 * the last one silently, so such a file would say two things at once.
 */
export function repeatedKey(text: string): string | undefined {
  const objects: Array<Set<string> | null> = [];
  let keyNext = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const keys = objects[objects.length - 1];
      if (keyNext && keys !== null && keys !== undefined) {
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        if (keys.has(key)) return key;
        keys.add(key);
        keyNext = false;
      }
      i = end;
    } else if (ch === "{") {
      objects.push(new Set());
      keyNext = true;
    } else if (ch === "[") {
      objects.push(null);
      keyNext = false;
    } else if (ch === "}" || ch === "]") {
      objects.pop();
      keyNext = false;
    } else if (ch === ",") {
      keyNext = objects[objects.length - 1] instanceof Set;
    }
  }
  return undefined;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new AccessPolicyError(`unknown key "${key}" in ${where}`);
  }
  for (const key of allowed) {
    if (!own(value, key)) throw new AccessPolicyError(`${where} has no "${key}"`);
  }
}

/** Parse and validate the text of access.json; throws {@link AccessPolicyError} on anything unexpected. */
export function parseAccessPolicy(text: string): AccessPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new AccessPolicyError(`it is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!isPlainObject(raw)) throw new AccessPolicyError("it is not a JSON object");
  const repeated = repeatedKey(text);
  if (repeated !== undefined) throw new AccessPolicyError(`the key ${JSON.stringify(repeated)} appears twice in one object`);
  onlyKeys(raw, ["version", "owners", "profiles", "legacy"], "the policy");
  if (raw.version !== ACCESS_POLICY_VERSION) throw new AccessPolicyError(`version must be ${ACCESS_POLICY_VERSION}`);

  if (!isPlainObject(raw.owners)) throw new AccessPolicyError("owners must be an object");
  const owners: Record<string, PolicyOwner> = {};
  for (const [id, value] of Object.entries(raw.owners)) {
    if (!POLICY_NAME.test(id)) throw new AccessPolicyError(`owner id "${id}" must be 1-32 lower-case letters, digits and -`);
    if (!isPlainObject(value)) throw new AccessPolicyError(`owner "${id}" must be an object`);
    onlyKeys(value, ["name"], `owner "${id}"`);
    if (typeof value.name !== "string" || value.name.trim() === "") throw new AccessPolicyError(`owner "${id}" needs a non-empty name`);
    owners[id] = { name: value.name };
  }
  if (Object.keys(owners).length === 0) throw new AccessPolicyError("owners is empty");

  if (!isPlainObject(raw.profiles)) throw new AccessPolicyError("profiles must be an object");
  const profiles: Record<string, PolicyProfile> = {};
  for (const [name, value] of Object.entries(raw.profiles)) {
    if (!POLICY_NAME.test(name)) throw new AccessPolicyError(`profile name "${name}" must be 1-32 lower-case letters, digits and -`);
    if (!isPlainObject(value)) throw new AccessPolicyError(`profile "${name}" must be an object`);
    onlyKeys(value, ["owners", "sensitive"], `profile "${name}"`);
    if (!Array.isArray(value.owners) || value.owners.length === 0) throw new AccessPolicyError(`profile "${name}" needs a non-empty owners list`);
    const admitted: string[] = [];
    for (const owner of value.owners) {
      if (typeof owner !== "string" || !own(owners, owner)) throw new AccessPolicyError(`profile "${name}" names an unknown owner ${JSON.stringify(owner)}`);
      if (admitted.includes(owner)) throw new AccessPolicyError(`profile "${name}" names the owner "${owner}" twice`);
      admitted.push(owner);
    }
    if (typeof value.sensitive !== "boolean") throw new AccessPolicyError(`profile "${name}": sensitive must be true or false`);
    profiles[name] = { owners: admitted, sensitive: value.sensitive };
  }
  if (Object.keys(profiles).length === 0) throw new AccessPolicyError("profiles is empty");

  if (!isPlainObject(raw.legacy)) throw new AccessPolicyError("legacy must be an object");
  onlyKeys(raw.legacy, ["owner", "profile"], "legacy");
  const legacyOwner = raw.legacy.owner;
  const legacyProfile = raw.legacy.profile;
  if (typeof legacyOwner !== "string" || !own(owners, legacyOwner)) throw new AccessPolicyError(`legacy names an unknown owner ${JSON.stringify(legacyOwner)}`);
  if (typeof legacyProfile !== "string" || !own(profiles, legacyProfile)) throw new AccessPolicyError(`legacy names an unknown profile ${JSON.stringify(legacyProfile)}`);
  if (!profiles[legacyProfile].owners.includes(legacyOwner)) {
    throw new AccessPolicyError(`the legacy owner "${legacyOwner}" is not admitted to the legacy profile "${legacyProfile}"`);
  }
  return { explicit: true, owners, profiles, legacy: { owner: legacyOwner, profile: legacyProfile } };
}

/**
 * Whether `owner` is admitted to `profile` under an explicit policy. The
 * implicit policy names no owner and no profile, so it admits nobody here:
 * callers skip the check under it (the behaviour of req 4153eb29).
 */
export function isAdmitted(policy: AccessPolicy, owner: string | undefined, profile: string | undefined): boolean {
  if (!policy.explicit || owner === undefined || profile === undefined) return false;
  if (!own(policy.profiles, profile)) return false;
  return policy.profiles[profile].owners.includes(owner);
}

/** Whether `profile` is sensitive (its sessions end 24 hours after the sign-in). */
export function isSensitive(policy: AccessPolicy, profile: string | undefined): boolean {
  if (!policy.explicit || profile === undefined || !own(policy.profiles, profile)) return false;
  return policy.profiles[profile].sensitive;
}
