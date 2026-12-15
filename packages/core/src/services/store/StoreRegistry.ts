/**
 * Device registry of the store (RFC daa1988f Ч1, req 842520ce): which vault
 * belongs to which audience. One JSON file `<store>/registry.json`.
 *
 * The binding is the audience boundary of the store: a vault takes revisions
 * only from the root of its own audience, and a vault once bound to one
 * audience is never silently moved to another (work content stays out of a
 * personal vault). It is also the list of roots `store gc` reads — every
 * registered vault's watermark and mount base keep their revisions alive.
 */

import { assertAudience, type StoreFsPort } from "./storeTypes";

/** File name of the registry inside the store root. */
export const STORE_REGISTRY_FILENAME = "registry.json";

/** One registered vault. */
export interface RegisteredVault {
  /** Absolute vault path. */
  vault: string;
  audience: string;
  registeredAt: string;
}

interface RegistryShape {
  version: 1;
  vaults: Record<string, { audience: string; registeredAt: string }>;
}

/** Thrown when a vault bound to one audience is asked to use another. */
export class AudienceMismatchError extends Error {
  constructor(
    readonly vault: string,
    readonly registered: string,
    readonly requested: string,
  ) {
    super(
      `store: vault ${vault} is registered with audience "${registered}", not "${requested}" — a vault never moves between audiences`,
    );
    this.name = "AudienceMismatchError";
  }
}

export class StoreRegistry {
  constructor(
    private readonly root: string,
    private readonly fs: StoreFsPort,
    private readonly now: () => Date = (): Date => new Date(),
  ) {}

  path(): string {
    return this.fs.join(this.root, STORE_REGISTRY_FILENAME);
  }

  /** The audience `vault` is bound to, or `null` when it is not registered. */
  async audienceOf(vault: string): Promise<string | null> {
    return (await this.read()).vaults[vault]?.audience ?? null;
  }

  /** Every registered vault. */
  async list(): Promise<RegisteredVault[]> {
    const shape = await this.read();
    return Object.entries(shape.vaults)
      .map(([vault, v]) => ({
        vault,
        audience: v.audience,
        registeredAt: v.registeredAt,
      }))
      .sort((a, b) => (a.vault < b.vault ? -1 : a.vault > b.vault ? 1 : 0));
  }

  /**
   * Bind `vault` to `audience`. Registering it again with the same audience
   * is a no-op; with another audience it is refused.
   */
  async bind(
    vault: string,
    audience: string,
  ): Promise<"registered" | "already"> {
    assertAudience(audience);
    const shape = await this.read();
    const current = shape.vaults[vault];
    if (current !== undefined) {
      if (current.audience !== audience) {
        throw new AudienceMismatchError(vault, current.audience, audience);
      }
      return "already";
    }
    shape.vaults[vault] = { audience, registeredAt: this.now().toISOString() };
    await this.fs.writeTextAtomic(this.path(), JSON.stringify(shape, null, 2));
    return "registered";
  }

  private async read(): Promise<RegistryShape> {
    const text = await this.fs.readText(this.path());
    if (text === null) return { version: 1, vaults: {} };
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error(
        `store: registry ${this.path()} is not valid JSON — fix or remove it by hand`,
      );
    }
    const r = raw as Partial<RegistryShape> | null;
    if (
      r === null ||
      typeof r !== "object" ||
      r.version !== 1 ||
      r.vaults === null ||
      typeof r.vaults !== "object"
    ) {
      throw new Error(
        `store: registry ${this.path()} has an unknown shape — fix or remove it by hand`,
      );
    }
    const vaults: RegistryShape["vaults"] = {};
    for (const [k, v] of Object.entries(r.vaults)) {
      if (
        v !== null &&
        typeof v === "object" &&
        typeof v.audience === "string" &&
        typeof v.registeredAt === "string"
      ) {
        vaults[k] = { audience: v.audience, registeredAt: v.registeredAt };
      }
    }
    return { version: 1, vaults };
  }
}
