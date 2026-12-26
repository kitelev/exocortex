import { BurstThrottle, RESOLVED_RESCAN_INTERVAL_MS } from "@plugin/infrastructure/timer";

// ems__Bug 351f95fe — the step runs on the first signal, at most once per
// interval while signals keep coming, and once after the last one.
describe("BurstThrottle (ems__Bug 351f95fe)", () => {
  const INTERVAL = 100;
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("BT1 a lone signal runs the step synchronously and exactly once", () => {
    const run = jest.fn();
    new BurstThrottle(run, INTERVAL).trigger();
    expect(run).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(INTERVAL * 10);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("BT2 a long burst runs the step once per interval, not once per signal, and once after the end", () => {
    const run = jest.fn();
    const throttle = new BurstThrottle(run, INTERVAL);
    // 100 signals, one each 10 ms: t = 0 … 990.
    for (let i = 0; i < 100; i++) {
      throttle.trigger();
      jest.advanceTimersByTime(10);
    }
    // t = 0, 100, …, 1000: the last one serves the signals after t = 900.
    expect(run).toHaveBeenCalledTimes(11);
    jest.advanceTimersByTime(INTERVAL * 10);
    expect(run).toHaveBeenCalledTimes(11);
  });

  it("BT3 after a quiet interval the next signal is served synchronously again", () => {
    const run = jest.fn();
    const throttle = new BurstThrottle(run, INTERVAL);
    throttle.trigger();
    jest.advanceTimersByTime(INTERVAL);
    throttle.trigger();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("BT4 flush serves a waiting signal now and does nothing without one", () => {
    const run = jest.fn();
    const throttle = new BurstThrottle(run, INTERVAL);
    throttle.flush();
    expect(run).not.toHaveBeenCalled();
    throttle.trigger();
    throttle.flush();
    expect(run).toHaveBeenCalledTimes(1);
    throttle.trigger();
    throttle.flush();
    expect(run).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(INTERVAL * 10);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("BT5 cancel drops the waiting signal", () => {
    const run = jest.fn();
    const throttle = new BurstThrottle(run, INTERVAL);
    throttle.trigger();
    throttle.trigger();
    throttle.cancel();
    jest.advanceTimersByTime(INTERVAL * 10);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("BT6 a throwing step does not turn the rest of the burst into one run per signal", () => {
    const run = jest.fn(() => {
      throw new Error("scan failed");
    });
    const throttle = new BurstThrottle(run, INTERVAL);
    expect(() => throttle.trigger()).toThrow("scan failed");
    throttle.trigger();
    throttle.trigger();
    expect(run).toHaveBeenCalledTimes(1);
    throttle.cancel();
  });

  it("BT7 after a flush the interval is counted from the flush, not from the first signal", () => {
    const run = jest.fn();
    const throttle = new BurstThrottle(run, INTERVAL);
    throttle.trigger();
    jest.advanceTimersByTime(INTERVAL / 2);
    throttle.trigger();
    throttle.flush();
    jest.advanceTimersByTime(INTERVAL * 0.75); // past the first signal's interval
    throttle.trigger();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("BT8 the step is told whether its signal waited", () => {
    const run = jest.fn();
    const throttle = new BurstThrottle(run, INTERVAL);
    throttle.trigger();
    throttle.trigger();
    jest.advanceTimersByTime(INTERVAL);
    throttle.trigger();
    throttle.flush();
    expect(run.mock.calls).toEqual([[false], [true], [true]]);
  });

  it("BT9 the state shown during a burst is at most 2 s old", () => {
    expect(RESOLVED_RESCAN_INTERVAL_MS).toBe(2000);
  });
});
