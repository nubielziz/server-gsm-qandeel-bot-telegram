// The service search of the chat, for typed words and for what a voice note said: words, meaning and a rerank model.
import { type Logger, RateLimiter } from '@gsm-bots/shared';
import { type BackendClient, BackendError } from '../backend/client';
import type { ServiceRow } from '../backend/schemas';
import { type Interpreter, cleanPhrases } from '../voice/interpreter';
import type { Embedder } from './embedder';
import type { MeaningIndex } from './meaning-index';
import { OpenRouterError } from './openrouter';
import { MAX_RERANK_DOCUMENTS, type Reranker } from './reranker';

/** The services one search shows: one message of buttons. */
export const SEARCH_SHOWN = 10;
/** The candidates the index gives for the sentence itself, and for the phrases a model made of it. */
const NEAREST_TO_SENTENCE = 25;
const NEAREST_TO_PHRASES = 20;
/** The most candidate ids the backend takes. */
const MAX_CANDIDATES = 60;

/** The steps a search may use beside the backend's search by words; each is optional and the search works without it. */
export interface FinderSteps {
  /** Turns a sentence into search phrases in the words of the trade. */
  readonly interpreter?: Interpreter;
  /** The embedding model and the index of service names: both or neither. */
  readonly meaning?: { readonly embedder: Embedder; readonly index: Pick<MeaningIndex, 'size' | 'nearest'> };
  /** Orders the rows the backend answered. */
  readonly reranker?: Reranker;
}

/** The limits of the paid steps for typed searches (a voice note has limits of its own). */
export interface FinderLimits {
  /** Typed searches one person may have read by the models a minute; further ones are searched by words. */
  readonly perMinute: number;
  /** The same for all people together an hour: the ceiling of the bill. */
  readonly perHourAll: number;
}

/** What {@link ServiceFinder} is built from. */
export interface ServiceFinderOptions {
  readonly backend: Pick<BackendClient, 'searchServices'>;
  readonly steps: FinderSteps;
  /** Whether typed searches use the steps too, and not only what a voice note said. */
  readonly typed: boolean;
  readonly limits: FinderLimits;
  readonly logger: Logger;
  readonly now?: () => number;
}

/** What a search found, and how. */
export interface Found {
  /** At most {@link SEARCH_SHOWN} services at the account's prices, best first. */
  readonly rows: readonly ServiceRow[];
  /** Whether the words went to a model outside the shop (the person is told so the first time). */
  readonly read: boolean;
  /** What a language model understood the sentence to ask for, when it named something: text from outside. */
  readonly lookingFor?: string;
  /** The numbers of the search, for the log: never its words. */
  readonly trace: {
    readonly phrases: number;
    readonly candidates: number;
    readonly ranked: boolean;
  };
}

/**
 * Searches the services an account may order.
 *
 * Why: the owner's orders. A search by the words of a sentence fails where the trade names a thing differently from the
 * person, and on every Arabic sentence, so three steps were added around the backend's search, each paid for and each
 * optional:
 * 1. a language model turns the sentence into phrases in the words of the trade (`Interpreter`);
 * 2. an embedding model finds the service names nearest in meaning to the sentence and to the phrases (`MeaningIndex`):
 *    candidate ids, which the backend answers only when the account may order them;
 * 3. a rerank model puts the rows the backend answered in order (`Reranker`).
 * The backend still decides what is shown and at what price; the steps only change which of those services come first. When
 * a step fails, is switched off or is over its limit, the search goes on without it, down to the plain search by words.
 *
 * The sentence, the phrases and the titles are text from outside: they are search queries and nothing more, they are never
 * written to the log, and nothing a model answers selects a service, fills an order or confirms anything.
 */
export class ServiceFinder {
  private readonly perMinute: RateLimiter;
  private readonly perHourAll: RateLimiter;
  private readonly logger: Logger;

  constructor(private readonly options: ServiceFinderOptions) {
    const now = options.now ?? Date.now;
    const { perMinute, perHourAll } = options.limits;
    this.perMinute = new RateLimiter({ capacity: perMinute, refillPerSecond: perMinute / 60 }, now);
    this.perHourAll = new RateLimiter({ capacity: perHourAll, refillPerSecond: perHourAll / 3600 }, now);
    this.logger = options.logger.child('search');
  }

  /** Whether any step that sends words outside the shop is switched on. */
  get reads(): boolean {
    const { interpreter, meaning, reranker } = this.options.steps;
    return interpreter !== undefined || meaning !== undefined || reranker !== undefined;
  }

  /**
   * Finds services for typed words or for what a voice note said.
   *
   * @param telegramUserId the person
   * @param search `text`: the words or the transcript, one line of at most 300 characters; `spoken`: true for a transcript
   *   (its limits were taken by the voice handler; a typed search takes the limits of this class); `plain`: true to search
   *   by words only, whatever is switched on (a person outside a trial)
   * @returns the rows to show, what was understood, and the numbers of the search
   * @throws {BackendError} as the backend's search does (`NOT_LINKED`, `ACCOUNT_SUSPENDED`, ...)
   */
  async find(
    telegramUserId: number,
    search: { readonly text: string; readonly spoken: boolean; readonly plain?: boolean },
  ): Promise<Found> {
    const { text, spoken } = search;
    const { interpreter, meaning, reranker } = this.options.steps;
    const byWords = async (): Promise<Found> => {
      const rows = await this.options.backend.searchServices(telegramUserId, { q: text, spoken });
      return { rows: rows.slice(0, SEARCH_SHOWN), read: false, trace: { phrases: 0, candidates: 0, ranked: false } };
    };
    // An IMEI, a serial or a phone number is not a question about a service: such words stay inside the shop.
    if (search.plain === true || !this.reads || holdsNumber(text)) return byWords();
    if (!spoken && !(this.options.typed && this.allow(telegramUserId))) return byWords();

    // 1. The phrases. A few typed words in Latin letters already are one, and are not sent to the model.
    const understood = interpreter && (spoken || isSentence(text)) ? await interpreter.phrases(text) : undefined;
    let phrases = understood === undefined ? [] : cleanPhrases(understood);
    // The model read the sentence and found no service asked for: the nearest names would be noise. Words only.
    if (understood !== undefined && phrases.length === 0) return { ...(await byWords()), read: true };
    const lookingFor = phrases[0];
    // No model, or no answer from it: a few words in Latin letters are searched as a phrase themselves, so the candidates
    // by meaning never push out a service that holds the very words.
    if (understood === undefined && !isSentence(text)) phrases = cleanPhrases([text]);

    // 2. The candidates by meaning.
    const ids = meaning ? await this.candidates(meaning, text, lookingFor === undefined ? [] : phrases) : [];

    // 3. The backend: what the account may order among them, and what the phrases find by words.
    const rows = await this.ask(telegramUserId, { q: text, spoken, phrases, ids });

    // 4. The order.
    let shown = rows.slice(0, SEARCH_SHOWN);
    let ranked = false;
    if (reranker && rows.length > 1) {
      const listed = rows.slice(0, MAX_RERANK_DOCUMENTS);
      try {
        const order = await reranker.order(
          lookingFor === undefined ? text : `${text} (${phrases.join(', ')})`,
          listed.map((row) => `${row.name} | ${row.category.name}`),
          SEARCH_SHOWN,
        );
        shown = order.flatMap((at) => (listed[at] ? [listed[at]] : []));
        ranked = true;
      } catch (error) {
        this.failed('The rerank model gave no order; the rows keep the order of the search.', error);
      }
    }
    return {
      rows: shown,
      read: true,
      ...(lookingFor === undefined ? {} : { lookingFor }),
      trace: { phrases: lookingFor === undefined ? 0 : phrases.length, candidates: ids.length, ranked },
    };
  }

  /** The ids nearest in meaning to the sentence and to the phrases, dealt turn by turn; none when the step cannot answer. */
  private async candidates(
    meaning: NonNullable<FinderSteps['meaning']>,
    text: string,
    phrases: readonly string[],
  ): Promise<number[]> {
    if (meaning.index.size === 0) return [];
    let vectors: Float32Array[];
    try {
      vectors = await meaning.embedder.embed(phrases.length > 0 ? [text, phrases.join(', ')] : [text], 'query');
    } catch (error) {
      this.failed('The embedding model gave no vector; the search goes on by words.', error);
      return [];
    }
    const bySentence = vectors[0] ? meaning.index.nearest(vectors[0], NEAREST_TO_SENTENCE) : [];
    const byPhrases = vectors[1] ? meaning.index.nearest(vectors[1], NEAREST_TO_PHRASES) : [];
    const ids: number[] = [];
    for (let at = 0; at < Math.max(bySentence.length, byPhrases.length); at++) {
      for (const id of [bySentence[at], byPhrases[at]]) {
        if (id !== undefined && !ids.includes(id) && ids.length < MAX_CANDIDATES) ids.push(id);
      }
    }
    return ids;
  }

  /** Asks the backend; one that refuses the phrases or the candidates (an older release) is asked again by words alone. */
  private async ask(
    telegramUserId: number,
    search: { q: string; spoken: boolean; phrases: readonly string[]; ids: readonly number[] },
  ): Promise<readonly ServiceRow[]> {
    const { q, spoken, phrases, ids } = search;
    try {
      return await this.options.backend.searchServices(telegramUserId, {
        q,
        spoken,
        phrases,
        ...(ids.length > 0 ? { ids, limit: MAX_RERANK_DOCUMENTS } : {}),
      });
    } catch (error) {
      const extras = phrases.length > 0 || ids.length > 0;
      if (!(error instanceof BackendError) || error.code !== 'VALIDATION_FAILED' || !extras) throw error;
      this.logger.warn('The backend refused the phrases or the candidates; the words are searched instead.');
      return this.options.backend.searchServices(telegramUserId, { q, spoken });
    }
  }

  /** Whether a typed search may use the paid steps now; when not, what was taken is given back. */
  private allow(telegramUserId: number): boolean {
    const key = String(telegramUserId);
    if (!this.perMinute.take(key).allowed) return false;
    if (!this.perHourAll.take('all').allowed) {
      this.perMinute.giveBack(key);
      this.logger.warn('The paid search steps are at their ceiling; typed searches go on by words.');
      return false;
    }
    return true;
  }

  private failed(message: string, error: unknown): void {
    this.logger.error(message, {
      status: error instanceof OpenRouterError ? error.status : 0,
      reason: error instanceof OpenRouterError ? error.reason : 'unknown',
    });
  }
}

/**
 * Whether typed words read as a sentence to understand and not as search words: four words or more, or any letter that is
 * not Latin (Arabic, for one: no title of the catalog holds its words).
 */
export function isSentence(text: string): boolean {
  return text.trim().split(/\s+/).length >= 4 || /[^\P{L}\p{Script=Latin}]/u.test(text);
}

/**
 * Whether a text holds a long number: eight digits or more, alone or grouped by spaces and dashes (an IMEI, a serial number,
 * a phone number, an order number). Such a text is searched by words only and sent to no model.
 */
export function holdsNumber(text: string): boolean {
  return /(?:\d[\s-]?){8,}/.test(text);
}
