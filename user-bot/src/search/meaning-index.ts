// The meaning index: one vector for the name of every service on offer, kept in memory, and the nearest names to a sentence.
import type { Logger } from '@gsm-bots/shared';
import { EMBED_BATCH, type Embedder } from './embedder';
import { OpenRouterError } from './openrouter';

/** A service as the index names it. */
export interface NamedService {
  readonly id: number;
  readonly name: string;
  readonly category: string;
}

/** What {@link MeaningIndex} is built from. */
export interface MeaningIndexOptions {
  readonly embedder: Embedder;
  /** Reads the names of every service on offer (all pages of the backend's names route). */
  readonly names: () => Promise<readonly NamedService[]>;
  readonly logger: Logger;
  /**
   * The most services indexed; the rest are found by words only and the log says so. Default 8,000: measured, 20,000 names
   * of 768 numbers take over 200 MB while they are built, too near the 256 MB the container is given.
   */
  readonly maxServices?: number;
  /** The most names sent for a vector in one day (UTC): the ceiling of the index's bill. Default 100,000. */
  readonly namesPerDay?: number;
  readonly now?: () => number;
}

/** What one refresh did. */
export interface RefreshResult {
  /** The services the index now holds. */
  readonly size: number;
  /** The names sent for a vector in this refresh. */
  readonly embedded: number;
  /** False when the refresh stopped early (the names could not be read, a call failed or the day's ceiling was reached). */
  readonly complete: boolean;
}

interface Entry {
  readonly text: string;
  readonly vector: Float32Array;
}

/**
 * Keeps the vectors of the service names and finds the nearest to a query.
 *
 * Why: the owner's order: search by meaning with embeddings of the item names. The catalog has hundreds of services on offer,
 * not millions, so no vector database is needed: the vectors are one block of numbers in memory (a few megabytes) and a search
 * compares the query with every one of them, which takes about a millisecond. The index holds names and ids and nothing else,
 * and what it finds are candidates only: the backend answers a candidate only when the account that asked may order it, at
 * that account's price.
 *
 * A refresh reads the names again and sends for a vector only the names that are new or changed; a service no longer on offer
 * leaves the index. A refresh that fails keeps what it had: the search goes on with the last good index, or by words alone.
 * Nothing is written to disk: after a restart the index is built again (a fraction of a cent).
 */
export class MeaningIndex {
  private entries = new Map<number, Entry>();
  private ids: number[] = [];
  private matrix = new Float32Array(0);
  private dimensions = 0;
  private refreshing = false;
  private day = '';
  private sentToday = 0;
  private readonly logger: Logger;
  private readonly now: () => number;

  constructor(private readonly options: MeaningIndexOptions) {
    this.logger = options.logger.child('index');
    this.now = options.now ?? Date.now;
  }

  /** The number of services the index holds; 0 until the first refresh ends. */
  get size(): number {
    return this.ids.length;
  }

  /**
   * Brings the index up to date with the catalog. Never throws: a failure is logged and the index keeps what it had.
   *
   * @returns what was done; `complete` is false when it stopped early
   */
  async refresh(): Promise<RefreshResult> {
    if (this.refreshing) return { size: this.size, embedded: 0, complete: false };
    this.refreshing = true;
    try {
      return await this.run();
    } finally {
      this.refreshing = false;
    }
  }

  private async run(): Promise<RefreshResult> {
    let services: readonly NamedService[];
    try {
      services = await this.options.names();
    } catch (error) {
      this.logger.warn('The service names could not be read; the meaning index keeps what it has.', {
        kind: error instanceof Error ? error.name : 'unknown',
        size: this.size,
      });
      return { size: this.size, embedded: 0, complete: false };
    }
    const max = this.options.maxServices ?? 8_000;
    if (services.length > max) {
      this.logger.warn('More services than the meaning index takes; the rest are found by words only.', {
        services: services.length,
        max,
      });
      services = services.slice(0, max);
    }

    const next = new Map<number, Entry>();
    const missing: Array<{ id: number; text: string }> = [];
    for (const service of services) {
      const text = textOf(service);
      if (text === '') continue;
      const have = this.entries.get(service.id);
      if (have && have.text === text) next.set(service.id, have);
      else missing.push({ id: service.id, text });
    }

    let embedded = 0;
    let complete = true;
    for (let at = 0; at < missing.length; at += EMBED_BATCH) {
      const batch = missing.slice(at, at + EMBED_BATCH);
      if (!this.spend(batch.length)) {
        this.logger.error(
          "The meaning index reached its ceiling of names for today; the rest wait for tomorrow's refresh.",
        );
        complete = false;
        break;
      }
      try {
        const vectors = await this.options.embedder.embed(
          batch.map((item) => item.text),
          'document',
        );
        batch.forEach((item, i) => next.set(item.id, { text: item.text, vector: vectors[i]! }));
        embedded += batch.length;
      } catch (error) {
        this.logger.error('The embedding model refused the service names; the meaning index keeps what it has.', {
          status: error instanceof OpenRouterError ? error.status : 0,
          reason: error instanceof OpenRouterError ? error.reason : 'unknown',
        });
        complete = false;
        break;
      }
    }
    // A name that changed but got no new vector keeps its old one: a slightly stale candidate is better than none.
    if (!complete) {
      for (const item of missing) {
        const old = this.entries.get(item.id);
        if (old && !next.has(item.id)) next.set(item.id, old);
      }
    }
    this.install(next);
    this.logger.info('The meaning index was refreshed.', { services: this.size, embedded, complete });
    return { size: this.size, embedded, complete };
  }

  /**
   * Finds the services whose names are nearest in meaning to a query.
   *
   * @param query the vector of the query, of length 1
   * @param count the most ids wanted
   * @returns the ids, nearest first; none while the index is empty or when the vector is of another length
   */
  nearest(query: Float32Array, count: number): number[] {
    const dims = this.dimensions;
    if (this.ids.length === 0 || query.length !== dims || count <= 0) return [];
    const scores = new Float32Array(this.ids.length);
    for (let row = 0; row < this.ids.length; row++) {
      let sum = 0;
      const start = row * dims;
      for (let i = 0; i < dims; i++) sum += this.matrix[start + i]! * query[i]!;
      scores[row] = sum;
    }
    return [...scores.keys()]
      .sort((a, b) => scores[b]! - scores[a]!)
      .slice(0, count)
      .map((row) => this.ids[row]!);
  }

  /** Puts the entries into one block of numbers; entries of another vector length than the first are left out. */
  private install(entries: Map<number, Entry>): void {
    const first = entries.values().next().value;
    const dims = first ? first.vector.length : 0;
    const ids: number[] = [];
    for (const [id, entry] of entries) if (entry.vector.length === dims) ids.push(id);
    const matrix = new Float32Array(ids.length * dims);
    ids.forEach((id, row) => matrix.set(entries.get(id)!.vector, row * dims));
    this.entries = entries;
    this.ids = ids;
    this.matrix = matrix;
    this.dimensions = dims;
  }

  /** Counts names against the day's ceiling; false when the ceiling would be passed. */
  private spend(names: number): boolean {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.sentToday = 0;
    }
    if (this.sentToday + names > (this.options.namesPerDay ?? 100_000)) return false;
    this.sentToday += names;
    return true;
  }
}

/** The text a service is indexed by: its name, on one line. */
function textOf(service: NamedService): string {
  return service.name.replace(/\s+/g, ' ').trim().slice(0, 300);
}

/** When {@link keepFresh} refreshes. */
export interface FreshnessOptions {
  /** Milliseconds before the first refresh: not at once, so a process that keeps restarting pays for nothing. */
  readonly firstMs: number;
  /** Milliseconds between two refreshes that went well. */
  readonly everyMs: number;
  /** Milliseconds before another try after a refresh that stopped early. */
  readonly retryMs: number;
}

/**
 * Refreshes an index again and again until told to stop. A timer of this kind never keeps the process alive.
 *
 * @param index the index
 * @param options the waiting times
 * @returns the function that stops it
 */
export function keepFresh(index: Pick<MeaningIndex, 'refresh'>, options: FreshnessOptions): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const plan = (ms: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      void index.refresh().then(
        (result) => plan(result.complete ? options.everyMs : options.retryMs),
        () => plan(options.retryMs),
      );
    }, ms);
    timer.unref();
  };
  plan(options.firstMs);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
