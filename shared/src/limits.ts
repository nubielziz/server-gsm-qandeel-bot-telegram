// In-memory limits and ordering for one bot process: a token bucket per key, a queue that runs the work of one key in order,
// and a small set that remembers recent ids. One process serves one bot, so memory is the right place: nothing here needs to
// survive a restart, and a restart only makes the limits more generous for a moment.

/** Reads the current time in milliseconds; tests pass their own. */
export type Now = () => number;

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * A token bucket per key.
 *
 * Why: one Telegram user must not be able to make the bot (and through it the backend) work without bound. Each key holds up
 * to `capacity` tokens and gains `refillPerSecond`; an action takes one. Keys that have been full for a while are forgotten,
 * and the number of keys is capped so a flood of new users cannot grow the map without bound.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly options: {
      readonly capacity: number;
      readonly refillPerSecond: number;
      /** The most keys remembered at once; the oldest are dropped first. */
      readonly maxKeys?: number;
    },
    private readonly now: Now = Date.now,
  ) {
    if (!(options.capacity >= 1) || !(options.refillPerSecond > 0)) {
      throw new RangeError('A rate limiter needs a capacity of 1 or more and a positive refill.');
    }
  }

  /**
   * Takes one token of a key.
   *
   * @param key who is acting
   * @returns whether the action may go on, and after how many seconds it may be tried again when it may not
   */
  take(key: string): { readonly allowed: boolean; readonly retryAfterSeconds: number } {
    const now = this.now();
    const bucket = this.refilled(key, now);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((1 - bucket.tokens) / this.options.refillPerSecond)),
    };
  }

  /**
   * Gives a token back (the action turned out not to count, for example a correct link token).
   *
   * @param key who acted
   */
  giveBack(key: string): void {
    const bucket = this.buckets.get(key);
    if (bucket) bucket.tokens = Math.min(this.options.capacity, bucket.tokens + 1);
  }

  /** How many keys are remembered (for tests and the health page). */
  get size(): number {
    return this.buckets.size;
  }

  private refilled(key: string, now: number): Bucket {
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      this.evictIfFull();
      bucket = { tokens: this.options.capacity, updatedAt: now };
    } else {
      const gained = ((now - bucket.updatedAt) / 1000) * this.options.refillPerSecond;
      bucket.tokens = Math.min(this.options.capacity, bucket.tokens + Math.max(0, gained));
      bucket.updatedAt = now;
      // Re-insert so the map keeps the keys in order of last use (the eviction drops the first).
      this.buckets.delete(key);
    }
    this.buckets.set(key, bucket);
    return bucket;
  }

  private evictIfFull(): void {
    const max = this.options.maxKeys ?? 50_000;
    while (this.buckets.size >= max) {
      const oldest = this.buckets.keys().next();
      if (oldest.done) return;
      this.buckets.delete(oldest.value);
    }
  }
}

/**
 * Runs the tasks of one key one after another, and the tasks of different keys side by side.
 *
 * Why: two taps of one person must not run at once (the second would read the conversation before the first has written
 * it), while one slow person must not hold up everybody else. A key may wait with at most `maxPending` tasks: more than that
 * is a flood, and the extra task is refused instead of queued.
 */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly pending = new Map<string, number>();

  constructor(private readonly maxPending = 5) {}

  /**
   * Queues a task behind the other tasks of its key.
   *
   * @param key whose turn it is
   * @param task the work; an error it throws is passed to `onError` and never stops the queue
   * @param onError what to do with an error (log it)
   * @returns false when the key already has `maxPending` tasks waiting and this one was dropped
   */
  push(key: string, task: () => Promise<void>, onError: (error: unknown) => void): boolean {
    const waiting = this.pending.get(key) ?? 0;
    if (waiting >= this.maxPending) return false;
    this.pending.set(key, waiting + 1);
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous
      .then(task)
      .catch(onError)
      .finally(() => {
        const left = (this.pending.get(key) ?? 1) - 1;
        if (left <= 0) {
          this.pending.delete(key);
          // Nothing else was queued behind this task: forget the key.
          if (this.tails.get(key) === next) this.tails.delete(key);
        } else {
          this.pending.set(key, left);
        }
      });
    this.tails.set(key, next);
    return true;
  }

  /** Resolves when every queued task has finished (shutdown and tests). */
  async idle(): Promise<void> {
    while (this.tails.size > 0) await Promise.allSettled([...this.tails.values()]);
  }
}

/**
 * Remembers the last ids it saw, up to a fixed count.
 *
 * Why: Telegram sends a webhook update again when the answer was slow; the same `update_id` must be handled once.
 */
export class RecentIds {
  private readonly seen = new Set<number>();

  constructor(private readonly capacity = 5_000) {}

  /**
   * Notes an id.
   *
   * @param id the id
   * @returns true when the id is new, false when it was seen before
   */
  add(id: number): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    if (this.seen.size > this.capacity) {
      const oldest = this.seen.values().next();
      if (!oldest.done) this.seen.delete(oldest.value);
    }
    return true;
  }
}

/**
 * Lets at most `perSecond` actions start each second, in the order they asked.
 *
 * Why: Telegram lets a bot send about 30 messages a second in all; the bot stays under it instead of meeting the refusal.
 */
export class Pacer {
  private nextFreeAt = 0;

  constructor(
    private readonly perSecond: number,
    private readonly now: Now = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    if (!(perSecond > 0)) throw new RangeError('A pacer needs a positive rate.');
  }

  /** Resolves when the caller may act. */
  async turn(): Promise<void> {
    const now = this.now();
    const at = Math.max(now, this.nextFreeAt);
    this.nextFreeAt = at + 1000 / this.perSecond;
    if (at > now) await this.sleep(at - now);
  }
}
