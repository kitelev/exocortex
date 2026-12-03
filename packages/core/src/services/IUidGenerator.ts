import { v4 as uuidv4, v5 as uuidv5 } from "uuid";

export interface IUidGenerator {
  next(): string;
}

export function liveUidGenerator(): IUidGenerator {
  return {
    next: () => uuidv4(),
  };
}

const SEED_NAMESPACE = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

export function seededUidGenerator(seed: string): IUidGenerator {
  let counter = 0;
  const seedNamespace = uuidv5(seed, SEED_NAMESPACE);
  return {
    next: () => {
      const name = `${seed}#${counter}`;
      counter += 1;
      return uuidv5(name, seedNamespace);
    },
  };
}

/**
 * req d30bb1c0 — namespace of caller-derived (name-based) asset uids:
 * UUIDv5 of `https://exocortex.my/` in the RFC 4122 URL namespace
 * (`6ba7b811-9dad-11d1-80b4-00c04fd430c8`). Fixed and documented so any caller
 * can compute the same uid without the CLI, e.g. in Python:
 * `uuid.uuid5(uuid.uuid5(uuid.NAMESPACE_URL, "https://exocortex.my/"), name)`.
 */
export const EXOCORTEX_NAME_UID_NAMESPACE = "b0583179-2f68-5e4b-815d-6cfa990d9b04";

/**
 * req d30bb1c0 — the uid a caller derives from a natural identity
 * (e.g. `<session uid>|start|<moment>`): UUIDv5 of `name` in
 * {@link EXOCORTEX_NAME_UID_NAMESPACE}. The same name always yields the same
 * uid, which is what lets `create --uid-v5` be idempotent.
 */
export function nameBasedUid(name: string): string {
  return uuidv5(name, EXOCORTEX_NAME_UID_NAMESPACE);
}
