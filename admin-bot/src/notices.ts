// The staff notice feed: the whole work of this bot. The backend keeps the notices (a new order, an order completed, an
// order that needs a person, a change of an amount) in one or several streams; the bot asks for what is waiting, posts each
// notice to the configured chats that get its kind and reports how far it got in each stream.
//
// The rules:
// - A chat gets at most one message every few seconds (Telegram allows about 20 a minute to a group), so waiting notices are
//   packed: as many whole notices as fit into one message, oldest first. Each round sends at most one message to each chat.
// - A stream is acknowledged up to the notice that EVERY chat has dealt with: delivered, or given up for that chat.
// - A chat that blocked the bot or removed it is given up for a while and the other chats go on. A chat that fails for a
//   passing reason keeps its place and is tried again, a few times; then the message it is stuck on is given up, so one bad
//   message cannot hold the feed for ever. When Telegram says "slow down", that chat waits as long as Telegram asked.
// - A notice of a kind a chat does not get counts as dealt with for that chat without being sent to it; a kind no chat gets
//   (one that is switched off) is so acknowledged without being sent at all.
// Delivery is at least once: the bot remembers in memory what each chat already got, so after a restart the notices that were
// not yet acknowledged are sent again.
import { type Logger, RateLimiter, type TelegramApi, TelegramError, userTag } from '@gsm-bots/shared';
import { type BackendClient, BackendError } from './backend/client';
import type { FeedItem, Notice } from './backend/schemas';
import { type Screen, packNotices } from './bot/screens';
import { type NotifyChat, chatWants } from './config';

/** Notices asked for in one round. */
export const BATCH = 100;
const MAX_BACKOFF_MS = 60_000;
/** Rounds one message may fail for a passing reason before it is given up for its chat. */
export const MAX_TRIES = 5;
/** How long a chat that cannot be reached is left alone before it is tried again. */
export const UNREACHABLE_PAUSE_MS = 5 * 60_000;
/** The most streams the bot follows; a backend that names more is not this bot's backend. */
const MAX_STREAMS = 32;

/** How the feed is doing, for `/status`. Times are in milliseconds. */
export interface FeedStatus {
  readonly lastSentAt?: number;
  readonly lastRoundAt?: number;
  readonly backendReachable?: boolean;
}

/** What the feed is built from. */
export interface NoticeFeedDeps {
  readonly api: TelegramApi;
  readonly backend: BackendClient;
  /** The chats that receive notices, each with the kinds it gets. */
  readonly chats: readonly NotifyChat[];
  readonly sendIntervalSeconds: number;
  readonly pollSeconds: number;
  readonly protectContent: boolean;
  readonly consoleOrigin?: string;
  /** A secret of the installation that the chat tags of the log are made with. */
  readonly logSalt: string;
  readonly logger: Logger;
  readonly now?: () => number;
}

/** What the bot remembers of one chat. Nothing of a notice's text is kept. */
interface ChatState {
  readonly id: number;
  /** Which kinds the chat gets. */
  readonly route: NotifyChat;
  /** The stand-in for the chat id in logs. */
  readonly tag: string;
  /** The last position dealt with for this chat, by stream. */
  readonly done: Map<string, number>;
  /** No message goes to the chat before this time (the pace, a back-off, or a "slow down" of Telegram). */
  notBefore: number;
  /** The chat cannot be reached: until this time its notices are given up without a try. */
  outUntil: number;
  /** The message the chat is stuck on (named by its first notice) and how often it failed. */
  stuck?: { readonly key: string; readonly tries: number };
  /** After Telegram refused a message of several notices: one notice a message, until one is accepted. */
  single: boolean;
}

/** An entry of the feed that holds its notice. */
type Readable = FeedItem & { readonly notice: Notice };

/** The outcome of one send. */
type Outcome =
  { readonly type: 'sent' | 'gone' | 'refused' | 'later' } | { readonly type: 'slow'; readonly seconds: number };

/** Sends the waiting notices, round after round. */
export class NoticeFeed {
  private readonly stopper = new AbortController();
  private running: Promise<void> | undefined;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly chats: readonly ChatState[];
  /** The last position reported to the backend, by stream. */
  private readonly acked = new Map<string, number>();
  /** One line an hour per chat that cannot be reached. */
  private readonly goneLog: RateLimiter;
  private facts: { lastSentAt?: number; lastRoundAt?: number; backendReachable?: boolean } = {};

  constructor(
    private readonly deps: NoticeFeedDeps,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.logger = deps.logger.child('notices');
    this.now = deps.now ?? Date.now;
    this.goneLog = new RateLimiter({ capacity: 1, refillPerSecond: 1 / 3600 }, this.now);
    this.chats = deps.chats.map((route) => ({
      id: route.id,
      route,
      tag: userTag(route.id, deps.logSalt),
      done: new Map<string, number>(),
      notBefore: 0,
      outUntil: 0,
      single: false,
    }));
  }

  /** Starts the rounds. */
  start(): void {
    this.running = this.loop();
  }

  /** Stops after the round in progress. */
  async stop(): Promise<void> {
    this.stopper.abort();
    await this.running;
  }

  /** How the feed is doing. */
  status(): FeedStatus {
    return { ...this.facts };
  }

  /**
   * Notes that a configured chat showed a sign of life (a message in it, or the bot was let back in), so it is tried again
   * at once instead of after its pause.
   *
   * @param chatId the chat
   */
  chatSeen(chatId: number): void {
    const chat = this.chats.find((known) => known.id === chatId);
    if (chat) chat.outUntil = 0;
  }

  /**
   * One round: read, send at most one message to each chat (of the notices whose kind it gets), report.
   *
   * @returns how many notices were read, and when to come back when a notice still waits (for a chat that was written to a
   *   moment ago, or because the backend holds more than it offered); `nextAt` is absent when nothing waits
   * @throws {BackendError} when the feed could not be read or the report could not be made; nothing is lost: what was sent
   *   is remembered and reported by a later round
   */
  async round(): Promise<{ readonly read: number; readonly nextAt?: number }> {
    const { backend } = this.deps;
    let items: readonly FeedItem[];
    try {
      items = await backend.notices(BATCH);
    } catch (error) {
      this.facts = { ...this.facts, lastRoundAt: this.now(), backendReachable: false };
      throw error;
    }
    this.facts = { ...this.facts, lastRoundAt: this.now(), backendReachable: true };
    if (items.length === 0) return { read: 0 };

    const streams = new Set(items.map((item) => item.stream));
    if (new Set([...this.acked.keys(), ...streams]).size > MAX_STREAMS) {
      throw new BackendError(200, 'BAD_ANSWER', 'The backend named more streams than the bot follows.');
    }
    for (const item of items) {
      if (item.notice === undefined && item.position > (this.acked.get(item.stream) ?? 0)) {
        this.logger.error('A notice could not be read; it is passed over.', where(item));
      }
    }

    // The chats are served side by side: a slow chat does not hold up the others.
    const waiting = await Promise.all(this.chats.map((chat) => this.serve(chat, items)));

    const positions: Record<string, number> = {};
    for (const stream of streams) {
      const reached = Math.min(...this.chats.map((chat) => chat.done.get(stream) ?? 0));
      if (reached > (this.acked.get(stream) ?? 0)) positions[stream] = reached;
    }
    if (Object.keys(positions).length > 0) {
      try {
        await backend.ackNotices(positions);
      } catch (error) {
        this.facts = { ...this.facts, backendReachable: false };
        throw error;
      }
      for (const [stream, position] of Object.entries(positions)) this.acked.set(stream, position);
    }
    const behind = this.chats.filter((_, index) => waiting[index]);
    if (behind.length > 0) return { read: items.length, nextAt: Math.min(...behind.map((chat) => chat.notBefore)) };
    // A full batch means the backend holds more than it offered.
    return items.length >= BATCH ? { read: items.length, nextAt: this.now() } : { read: items.length };
  }

  /** Whether a notice is sent to a chat: it could be read, and the chat gets its kind. */
  private wanted(chat: ChatState, item: FeedItem): item is Readable {
    return item.notice !== undefined && chatWants(chat.route, item.notice.kind);
  }

  /**
   * Serves one chat for one round: at most one message.
   *
   * @returns whether a notice still waits for this chat
   */
  private async serve(chat: ChatState, items: readonly FeedItem[]): Promise<boolean> {
    const pending = items.filter((item) => item.position > (chat.done.get(item.stream) ?? 0));
    if (pending.length === 0) return false;
    if (chat.outUntil > this.now()) {
      // The chat cannot be reached: its notices are given up, so the other chats and the feed go on.
      this.pass(chat, pending);
      return false;
    }

    const candidates = pending.filter((item): item is Readable => this.wanted(chat, item));
    let screen: Screen | undefined;
    let count = 0;
    if (candidates.length > 0 && this.now() >= chat.notBefore) {
      const packed = packNotices(
        (chat.single ? candidates.slice(0, 1) : candidates).map((item) => item.notice),
        this.deps.consoleOrigin,
      );
      ({ count, screen } = packed);
    }
    const sending = new Set<FeedItem>(candidates.slice(0, count));

    // What this round deals with for the chat, in the order of the feed: the notices of the message, and the notices that are
    // not sent to it at all (a kind it does not get, a notice that could not be read) as long as nothing of their stream waits
    // before them.
    const plan: FeedItem[] = [];
    const held = new Set<string>();
    for (const item of pending) {
      if (sending.has(item)) plan.push(item);
      else if (this.wanted(chat, item)) held.add(item.stream);
      else if (!held.has(item.stream)) plan.push(item);
    }

    if (screen === undefined || count === 0) {
      this.pass(chat, plan);
      return held.size > 0;
    }

    const outcome = await this.send(chat, screen);
    switch (outcome.type) {
      case 'sent':
        this.pass(chat, plan);
        delete chat.stuck;
        chat.single = false;
        chat.notBefore = this.now() + this.deps.sendIntervalSeconds * 1000;
        this.facts = { ...this.facts, lastSentAt: this.now() };
        this.logger.debug('Notices were sent.', { chat: chat.tag, notices: count });
        return held.size > 0;
      case 'gone':
        chat.outUntil = this.now() + UNREACHABLE_PAUSE_MS;
        delete chat.stuck;
        this.pass(chat, pending);
        return false;
      case 'slow':
        // Telegram named the wait; it is not a failure of the message, so it does not count against it.
        chat.notBefore = this.now() + outcome.seconds * 1000;
        return true;
      case 'refused':
        chat.notBefore = this.now() + this.deps.sendIntervalSeconds * 1000;
        if (count > 1) {
          // One of several notices is not accepted: they are sent one a message, so only that one is given up.
          chat.single = true;
          return true;
        }
        this.logger.error('Telegram will not accept a notice; it is given up for this chat.', {
          chat: chat.tag,
          ...where(candidates[0]!),
        });
        this.pass(chat, plan);
        return held.size > 0;
      case 'later': {
        const key = `${candidates[0]!.stream}:${candidates[0]!.position}`;
        const tries = chat.stuck?.key === key ? chat.stuck.tries + 1 : 1;
        if (tries >= MAX_TRIES) {
          this.logger.error('A message of notices failed too often; it is given up for this chat.', {
            chat: chat.tag,
            notices: count,
            ...where(candidates[0]!),
          });
          delete chat.stuck;
          this.pass(chat, plan);
          chat.notBefore = this.now() + this.deps.sendIntervalSeconds * 1000;
          return held.size > 0;
        }
        chat.stuck = { key, tries };
        // Each failure doubles the wait, so five tries span minutes, not seconds.
        chat.notBefore = this.now() + Math.min(MAX_BACKOFF_MS, this.deps.sendIntervalSeconds * 1000 * 2 ** tries);
        return true;
      }
    }
  }

  /** Marks entries of the feed as dealt with for a chat. */
  private pass(chat: ChatState, items: readonly FeedItem[]): void {
    for (const item of items) {
      if (item.position > (chat.done.get(item.stream) ?? 0)) chat.done.set(item.stream, item.position);
    }
  }

  /** Sends one message of notices to one chat and names what happened. */
  private async send(chat: ChatState, screen: Screen): Promise<Outcome> {
    try {
      await this.deps.api.sendMessage(chat.id, screen.html, {
        ...(screen.keyboard ? { keyboard: screen.keyboard } : {}),
        ...(this.deps.protectContent ? { protect: true } : {}),
      });
      return { type: 'sent' };
    } catch (error) {
      // Anything that is not an answer of Telegram is a fault of this program: the round fails and says so.
      if (!(error instanceof TelegramError)) throw error;
      if (unreachable(error)) {
        if (this.goneLog.take(String(chat.id)).allowed) {
          this.logger.error(
            'A configured chat cannot be reached (the bot was blocked or removed, the chat never started the bot, or a group became a supergroup with a new id). Its notices are given up until it can.',
            { chat: chat.tag, code: error.code },
          );
        }
        return { type: 'gone' };
      }
      if (error.code === 429) {
        const seconds = error.retryAfterSeconds ?? this.deps.sendIntervalSeconds;
        this.logger.warn('Telegram asked to slow down for a chat.', { chat: chat.tag, seconds });
        return { type: 'slow', seconds };
      }
      if (!error.retryable) {
        this.logger.warn('Telegram refused a message of notices.', { chat: chat.tag, code: error.code });
        return { type: 'refused' };
      }
      this.logger.warn('A message of notices could not be sent now.', { chat: chat.tag, code: error.code });
      return { type: 'later' };
    }
  }

  private async loop(): Promise<void> {
    let failures = 0;
    const pollMs = this.deps.pollSeconds * 1000;
    while (!this.stopper.signal.aborted) {
      let wait = pollMs;
      try {
        const { nextAt } = await this.round();
        failures = 0;
        // Come back when the first waiting chat may be written to again, and at the latest after the usual pause.
        if (nextAt !== undefined) wait = Math.min(pollMs, Math.max(200, nextAt - this.now()));
      } catch (error) {
        failures += 1;
        wait = Math.min(MAX_BACKOFF_MS, pollMs * 2 ** Math.min(failures, 5));
        this.logger.warn('A round of the notice feed failed.', { error, failures });
      }
      await Promise.race([
        this.sleep(wait),
        new Promise<void>((resolve) => this.stopper.signal.addEventListener('abort', () => resolve(), { once: true })),
      ]);
    }
  }
}

/**
 * Whether an error of Telegram means that no message will reach the chat as it is configured: the bot was blocked, removed
 * or never started, the chat does not exist, or a group became a supergroup (which gives it a new id).
 */
function unreachable(error: TelegramError): boolean {
  return (
    error.unreachableChat || (error.code === 400 && /upgraded to a supergroup|PEER_ID_INVALID/i.test(error.message))
  );
}

function where(item: FeedItem): { stream: string; position: number } {
  return { stream: item.stream, position: item.position };
}
