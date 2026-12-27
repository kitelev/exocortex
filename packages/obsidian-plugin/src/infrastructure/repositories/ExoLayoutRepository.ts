/**
 * The Layout repository lives in the core since RFC 40ac205a phase 1 (req
 * 48009c63-78fa-402b-80f2-c7782b4994ee). The plugin keeps its import path and
 * its timers: `window.setTimeout` / `window.clearTimeout` (the form the mobile
 * runtime and popout windows need), passed unless the caller brings its own.
 *
 * @module infrastructure/repositories
 */

import {
  ExoLayoutRepository as CoreExoLayoutRepository,
  type ExoLayoutRepositoryOptions,
  type ExoLayoutVaultAdapter,
} from "@kitelev/exocortex-core";

export type {
  ExoLayoutEventHandler,
  ExoLayoutLogger,
  ExoLayoutRepositoryOptions,
  ExoLayoutSnapshot,
  ExoLayoutVaultAdapter,
} from "@kitelev/exocortex-core";

export class ExoLayoutRepository extends CoreExoLayoutRepository {
  constructor(
    adapter: ExoLayoutVaultAdapter,
    options: ExoLayoutRepositoryOptions = {},
  ) {
    super(adapter, {
      setTimer: (cb, ms) => window.setTimeout(cb, ms),
      clearTimer: (handle) => window.clearTimeout(handle as number),
      ...options,
    });
  }
}
