/**
 * BurstThrottle — runs an expensive step on the FIRST signal of a burst, then at
 * most once per interval while signals keep coming, and always once after the
 * last one.
 *
 * Made for `metadataCache.on("resolved")` (ems__Bug 351f95fe). Obsidian fires it
 * after almost every file that is written, not once per vault parse, so a
 * full-vault scan done on each event costs O(files written × vault size): a
 * profile switch writing ~4 900 files into an ~18 000-note vault took 13 minutes,
 * most of it in those scans.
 *
 * Why not a plain trailing debounce: during a long burst it never fires, so the
 * scanned state would stay stale for the whole burst; and a lone event (the cold
 * start of issue #3368, a single edit) would be served late. Here a lone event is
 * served synchronously and the state is never older than one interval.
 */
export class BurstThrottle {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = false;

  constructor(
    /** `waited`: the signal was remembered first, so readers may have used stale state. */
    private readonly run: (waited: boolean) => void,
    private readonly intervalMs: number,
  ) {}

  /** A signal arrived: run now, or remember it until the interval ends. */
  trigger(): void {
    if (this.timer !== null) {
      this.pending = true;
      return;
    }
    this.start(false);
  }

  /** Run a remembered signal now — for a reader that must not see stale state. */
  flush(): void {
    if (!this.pending) return;
    this.cancel();
    this.start(true);
  }

  /** Forget the remembered signal and stop the timer. */
  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending = false;
  }

  private start(waited: boolean): void {
    // Armed BEFORE the step, so a throwing step cannot turn the next signals of
    // the burst back into one scan each.
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.pending) return;
      this.pending = false;
      this.start(true);
    }, this.intervalMs);
    this.run(waited);
  }
}

/** At most one full-vault rescan per this many ms while files keep arriving. */
export const RESOLVED_RESCAN_INTERVAL_MS = 2000;
