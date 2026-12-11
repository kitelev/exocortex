import type { App } from "obsidian";
import { waitForMetadataCacheReady } from "../../src/infrastructure/adapters/metadataCacheReady";

function fakeApp(initialized: boolean | undefined) {
  const handlers: Array<() => void> = [];
  const offrefs: unknown[] = [];
  const cache = {
    initialized,
    on: jest.fn((name: string, cb: () => void) => {
      expect(name).toBe("resolved");
      handlers.push(cb);
      return { id: handlers.length };
    }),
    offref: jest.fn((ref: unknown) => offrefs.push(ref)),
  };
  return { app: { metadataCache: cache } as unknown as App, cache, handlers, offrefs };
}

async function settled(p: Promise<void>): Promise<boolean> {
  let done = false;
  void p.then(() => {
    done = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  return done;
}

describe("waitForMetadataCacheReady (bug 195a42b2)", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("MR-1 an already-initialized cache resolves at once without subscribing", async () => {
    const f = fakeApp(true);
    expect(await settled(waitForMetadataCacheReady(f.app, 60_000))).toBe(true);
    expect(f.cache.on).not.toHaveBeenCalled();
  });

  it("MR-2 a cold cache waits for the first `resolved` event, then unsubscribes", async () => {
    jest.useFakeTimers();
    const f = fakeApp(false);
    const p = waitForMetadataCacheReady(f.app, 60_000);
    expect(await settled(p)).toBe(false);
    f.handlers[0]!();
    expect(await settled(p)).toBe(true);
    expect(f.cache.offref).toHaveBeenCalledWith({ id: 1 });
  });

  it("MR-3 a cache that never reports resolves after the timeout (no hang), then unsubscribes", async () => {
    jest.useFakeTimers();
    const f = fakeApp(undefined);
    const p = waitForMetadataCacheReady(f.app, 60_000);
    jest.advanceTimersByTime(59_999);
    expect(await settled(p)).toBe(false);
    jest.advanceTimersByTime(1);
    expect(await settled(p)).toBe(true);
    expect(f.cache.offref).toHaveBeenCalledWith({ id: 1 });
  });
});
