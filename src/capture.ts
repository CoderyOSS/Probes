/**
 * @description One captured arrival. `seq` counts from 1 per log (reset
 * restarts it), `at` is the arrival time in epoch milliseconds, `entry` is
 * what the interface captured.
 */
export interface CaptureEntry<T = unknown> {
  seq: number;
  at: number;
  entry: T;
}

/**
 * @description The result of a non-consuming read: `entries` holds every
 * entry with `seq > after`, `next` is the cursor to pass to the following
 * read, `truncated` reports that the log passed its bound and `from` the seq
 * the returned window starts at.
 */
export interface CaptureRead<T> {
  entries: CaptureEntry<T>[];
  next: number;
  truncated: boolean;
  from: number;
}

interface Watcher<T> {
  cursor: number;
  queue: CaptureEntry<T>[];
  notify: (() => void) | null;
  finished: boolean;
}

/**
 * @description A bounded, seq-counted capture log. `read` and `watch` never
 * consume: entries stay until the bound drops the oldest ones, and each
 * watcher keeps its own replay cursor and push queue.
 */
export class CaptureLog<T> {
  private bound: number;
  private entries: CaptureEntry<T>[] = [];
  private lastSeq = 0;
  private dropped = 0;
  private watchers = new Set<Watcher<T>>();

  constructor(bound = 10_000) {
    this.bound = bound;
  }

  /**
   * @description Record an entry with the next seq (from 1 at each reset).
   * Past the bound the oldest entries are dropped. Notifies waiting watchers.
   */
  append(entry: T): CaptureEntry<T> {
    this.lastSeq += 1;
    const captured: CaptureEntry<T> = {
      seq: this.lastSeq,
      at: Date.now(),
      entry,
    };
    this.entries.push(captured);
    if (this.entries.length > this.bound) {
      const remove = this.entries.length - this.bound;
      this.entries.splice(0, remove);
      this.dropped += remove;
    }
    for (const watcher of this.watchers) {
      if (captured.seq > watcher.cursor) {
        watcher.queue.push(captured);
        watcher.notify?.();
      }
    }
    return captured;
  }

  /**
   * @description Every entry with seq > after (default 0), without consuming.
   * `next` is the cursor for the following read. `truncated` reports that the
   * log has passed its bound and `from` the seq the returned window starts at.
   */
  read(after = 0): CaptureRead<T> {
    const entries = this.entries.filter((e) => e.seq > after);
    const truncated = this.dropped > 0;
    const from = entries.length > 0 ? entries[0].seq : after + 1;
    const next =
      entries.length > 0
        ? entries[entries.length - 1].seq
        : truncated
          ? from - 1
          : this.lastSeq;
    return { entries, next, truncated, from };
  }

  /**
   * @description An async iterable that yields every entry after `after`,
   * then new ones as they arrive, without consuming. When `after` is omitted
   * the cursor is the log's end at call time: only entries that arrive after
   * the call are yielded — pass `after: 0` to replay from the start. Entries
   * arriving between iterations are queued per watcher. Rejects when a wait
   * sees no arrival within timeout_ms (default 30 000).
   */
  watch(after?: number, timeout_ms = 30_000): AsyncIterable<CaptureEntry<T>> {
    const log = this;
    const cursor = after ?? this.lastSeq;
    const watcher: Watcher<T> = {
      cursor,
      queue: this.entries.filter((e) => e.seq > cursor),
      notify: null,
      finished: false,
    };
    log.watchers.add(watcher);

    const wait = () =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          watcher.notify = null;
          log.watchers.delete(watcher);
          reject(
            new Error(`watch timeout: no entry within ${timeout_ms}ms`)
          );
        }, timeout_ms);
        watcher.notify = () => {
          watcher.notify = null;
          clearTimeout(timer);
          resolve();
        };
      });

    return {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<CaptureEntry<T>>> {
            for (;;) {
              if (watcher.finished) {
                return { value: undefined, done: true };
              }
              const queued = watcher.queue.shift();
              if (queued) {
                watcher.cursor = queued.seq;
                return { value: queued, done: false };
              }
              log.watchers.add(watcher);
              await wait();
            }
          },
          return(): Promise<IteratorResult<CaptureEntry<T>>> {
            watcher.finished = true;
            log.watchers.delete(watcher);
            watcher.notify?.();
            watcher.notify = null;
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    };
  }

  /**
   * @description Empty the log and restart its count at 1. Watchers are
   * rewound to the new epoch so they keep following arrivals.
   */
  reset(): void {
    this.entries = [];
    this.lastSeq = 0;
    this.dropped = 0;
    for (const watcher of this.watchers) {
      watcher.cursor = 0;
      watcher.queue = [];
      watcher.notify?.();
    }
  }
}

/**
 * @description Resolve the log a call targets. A single-log map may omit
 * `target`; a multi-log map must name one, and an unknown name is refused.
 * `iface` names the interface in the error messages.
 */
export function requireTarget<T>(
  logs: Map<string, CaptureLog<T>>,
  target: string | undefined,
  iface: string
): CaptureLog<T> {
  if (target === undefined) {
    if (logs.size === 1) {
      return logs.values().next().value as CaptureLog<T>;
    }
    throw new Error(
      `target required; ${iface} has: ${[...logs.keys()].join(", ")}`
    );
  }
  const log = logs.get(target);
  if (!log) {
    throw new Error(
      `unknown target ${target}; ${iface} has: ${[...logs.keys()].join(", ")}`
    );
  }
  return log;
}
