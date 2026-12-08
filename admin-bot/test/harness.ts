// A fake Telegram and a fake backend for the bot's tests, with a clock the test moves. The fake backend checks every
// signature the way the real one must, serves the notice feed from its acknowledged positions, and refuses a report that
// moves a stream back or past what it offered.
import {
  SIGNATURE_HEADER,
  TelegramApi,
  type TelegramUpdate,
  canonicalText,
  createLogger,
  type Logger,
} from '@gsm-bots/shared';
import { BackendClient } from '../src/backend/client';
import { KNOWN_KINDS, type KnownKind } from '../src/backend/schemas';
import { AdminBot } from '../src/bot/bot';
import type { NotifyChat } from '../src/config';
import { NoticeFeed } from '../src/notices';

export const BOT_TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const SERVICE_KEY = 'k'.repeat(48);
/** A private chat of a staff member, a staff group, and a chat that is not configured. */
export const OWNER = 5550001234;
export const GROUP = -1005550009876;
export const STRANGER = 7770002222;

/** One call the bot made to Telegram, with the time of the test's clock. */
export interface TelegramCall {
  readonly method: string;
  readonly body: Record<string, unknown>;
  readonly at: number;
  /** Whether the fake Telegram accepted it. */
  readonly ok: boolean;
}

/** A recorded request to the fake backend. */
export interface BackendCall {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly body: unknown;
}

/** A refusal of the fake Telegram. */
export function refusal(code: number, description: string, retryAfter?: number): Response {
  return Response.json(
    {
      ok: false,
      error_code: code,
      description,
      ...(retryAfter === undefined ? {} : { parameters: { retry_after: retryAfter } }),
    },
    { status: code },
  );
}

/** What a test may set when it builds its world. */
export interface WorldOptions {
  /** The chats that get every kind that is on. */
  readonly chatIds?: readonly number[];
  /** The kinds that are on for those chats; `null` (the default) for every kind. */
  readonly kinds?: readonly KnownKind[] | null;
  /** Chats with kinds of their own, in place of `chatIds` and `kinds`. */
  readonly chats?: readonly NotifyChat[];
  readonly consoleOrigin?: string;
  readonly protectContent?: boolean;
  readonly sendIntervalSeconds?: number;
  /** The key the bot signs with; the fake backend always expects {@link SERVICE_KEY}. */
  readonly key?: string;
  /** How the feed's own loop waits; the default moves the test's clock and lets other work run. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** The world a test runs in. */
export class World {
  readonly telegram: TelegramCall[] = [];
  readonly backendCalls: BackendCall[] = [];
  readonly nonces = new Set<string>();
  /** Every line the bot logged, at the lowest level. */
  readonly logs: string[] = [];
  /** The notices the fake backend holds, in the order they were made. */
  readonly feedItems: Array<Record<string, unknown>> = [];
  /** How far each stream was acknowledged, and the highest position offered. */
  readonly acked: Record<string, number> = {};
  readonly offered: Record<string, number> = {};
  /** The bodies of the reports the bot made. */
  readonly acks: unknown[] = [];
  /** Makes the fake backend give no answer at all. */
  failBackend: 'unreachable' | undefined;
  /** When set, the fake backend answers the feed route with exactly this body. */
  rawFeed: unknown;
  /** How many of the next reports the fake backend fails to take. */
  loseAcks = 0;
  /** How far the bot's clock is off the backend's, in milliseconds. */
  clockSkewMs = 0;
  /** How the fake Telegram answers a call; nothing returned means it accepts. */
  telegramAnswer: (method: string, body: Record<string, unknown>) => Response | undefined = () => undefined;
  now = Date.parse('2026-12-08T10:00:00.000Z');
  /** The waits of the feed's own loop, in milliseconds. */
  readonly waits: number[] = [];
  private updateId = 0;
  readonly logger: Logger;
  readonly api: TelegramApi;
  readonly backend: BackendClient;
  readonly feed: NoticeFeed;
  readonly bot: AdminBot;

  constructor(options: WorldOptions = {}) {
    this.logger = createLogger({ level: 'debug', sink: (line) => this.logs.push(line) });
    this.api = new TelegramApi({
      token: BOT_TOKEN,
      logger: this.logger,
      sendsPerSecond: 10_000,
      fetch: ((url: string, init: RequestInit) => {
        const method = url.slice(url.lastIndexOf('/') + 1);
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        const refused = this.telegramAnswer(method, body);
        this.telegram.push({ method, body, at: this.now, ok: refused === undefined });
        return Promise.resolve(
          refused ??
            Response.json({
              ok: true,
              result: method === 'sendMessage' ? { message_id: 900 + this.telegram.length } : true,
            }),
        );
      }) as unknown as typeof fetch,
    });
    this.backend = new BackendClient({
      origin: 'http://api.internal',
      keyId: 'admin-bot',
      key: options.key ?? SERVICE_KEY,
      timeoutMs: 1000,
      logger: this.logger,
      now: () => this.now + this.clockSkewMs,
      fetch: ((url: string, init: RequestInit) => this.serve(url, init)) as unknown as typeof fetch,
    });
    const kinds = options.kinds ?? null;
    const chats =
      options.chats ??
      (options.chatIds ?? [OWNER]).map((id) => ({ id, kinds: kinds ?? KNOWN_KINDS, later: kinds === null }));
    const sleep =
      options.sleep ??
      (async (ms: number): Promise<void> => {
        this.waits.push(ms);
        this.now += ms;
        await new Promise((resolve) => setTimeout(resolve, 1));
      });
    this.feed = new NoticeFeed(
      {
        api: this.api,
        backend: this.backend,
        chats,
        sendIntervalSeconds: options.sendIntervalSeconds ?? 3,
        pollSeconds: 3,
        protectContent: options.protectContent ?? true,
        ...(options.consoleOrigin !== undefined ? { consoleOrigin: options.consoleOrigin } : {}),
        logSalt: 'salt',
        logger: this.logger,
        now: () => this.now,
      },
      sleep,
    );
    this.bot = new AdminBot({
      api: this.api,
      config: { notify: { chats } },
      logger: this.logger,
      username: 'staff_notice_bot',
      logSalt: 'salt',
      status: () => this.feed.status(),
      onChatSeen: (chatId) => this.feed.chatSeen(chatId),
      now: () => this.now,
    });
  }

  /** Adds a notice to the fake backend's feed, at the next position of its stream. */
  push(notice: Record<string, unknown> = {}): Record<string, unknown> {
    const stream = typeof notice.stream === 'string' ? notice.stream : 'orders';
    const position = this.feedItems.filter((item) => item.stream === stream).length + 1;
    const made = {
      stream,
      position,
      kind: 'order_new',
      occurredAt: '2026-12-08T09:58:12.000Z',
      title: `New order #${1000 + position}`,
      lines: ['Service: iPhone unlock', 'Account: Zain Mobile Hub', 'Amount: 12.00 USD', 'Source: API'],
      link: `/orders?order=${1000 + position}`,
      ...notice,
    };
    this.feedItems.push(made);
    return made;
  }

  /**
   * Runs rounds of the feed, moving the clock to the time each round asks to come back at, until nothing waits.
   *
   * @param maxRounds stops a test that would never end
   * @returns how many rounds ran
   */
  async drain(maxRounds = 200): Promise<number> {
    for (let rounds = 1; rounds <= maxRounds; rounds += 1) {
      const { nextAt } = await this.feed.round();
      if (nextAt === undefined) return rounds;
      this.now = Math.max(this.now, nextAt);
    }
    throw new Error('The feed did not come to rest.');
  }

  /** Sends a text message into a chat and waits until it is handled. */
  async say(
    text: string,
    chat: { id: number; type: string } = { id: OWNER, type: 'private' },
    from: { id: number; is_bot: boolean } = { id: chat.id > 0 ? chat.id : OWNER, is_bot: false },
  ): Promise<void> {
    this.bot.handle({
      update_id: (this.updateId += 1),
      message: { message_id: this.updateId, from, chat, date: 1, text },
    } as TelegramUpdate);
    await this.bot.idle();
  }

  /** The messages the fake Telegram accepted, oldest first; of one chat when `chatId` is given. */
  sent(chatId?: number): TelegramCall[] {
    return this.telegram.filter(
      (call) => call.method === 'sendMessage' && call.ok && (chatId === undefined || call.body.chat_id === chatId),
    );
  }

  /** Every try to send to a chat, accepted or not. */
  tries(chatId: number): TelegramCall[] {
    return this.telegram.filter((call) => call.method === 'sendMessage' && call.body.chat_id === chatId);
  }

  /** The texts of the accepted messages, oldest first. */
  texts(chatId?: number): string[] {
    return this.sent(chatId).map((call) => String(call.body.text));
  }

  /** The link buttons under the last accepted message. */
  buttons(): Array<{ text: string; url?: string; callback_data?: string }> {
    const markup = this.sent().at(-1)?.body.reply_markup as
      { inline_keyboard?: Array<Array<{ text: string; url?: string; callback_data?: string }>> } | undefined;
    return (markup?.inline_keyboard ?? []).flat();
  }

  private problem(status: number, code: string): Response {
    return Response.json(
      { type: 'about:blank', title: code, status, code, detail: `${code} detail`, requestId: 'r' },
      { status },
    );
  }

  private serve(url: string, init: RequestInit): Promise<Response> {
    if (this.failBackend === 'unreachable') return Promise.reject(new TypeError('connection refused'));
    const parsed = new URL(url);
    const pathAndQuery = `${parsed.pathname}${parsed.search}`;
    const headers = init.headers as Record<string, string>;
    const bodyText = typeof init.body === 'string' ? init.body : '';
    const method = init.method ?? 'GET';
    // The check the real backend makes: the header's parts, a fresh time, a nonce never seen, and the HMAC of the canonical text.
    const signature = /^keyId=([a-z0-9-]+),t=(\d+),n=([A-Za-z0-9_-]{22}),v1=([0-9a-f]{64})$/.exec(
      headers[SIGNATURE_HEADER] ?? '',
    );
    if (!signature) return Promise.resolve(this.problem(401, 'UNAUTHORIZED'));
    const [, keyId, time, nonce, mac] = signature;
    const expected = new Bun.CryptoHasher('sha256', SERVICE_KEY)
      .update(canonicalText({ method, pathAndQuery, body: bodyText, timestamp: Number(time), nonce: nonce! }))
      .digest('hex');
    if (
      keyId !== 'admin-bot' ||
      mac !== expected ||
      Math.abs(Number(time) - this.now / 1000) > 60 ||
      this.nonces.has(nonce!)
    ) {
      return Promise.resolve(this.problem(401, 'UNAUTHORIZED'));
    }
    this.nonces.add(nonce!);

    const body: unknown = bodyText === '' ? undefined : JSON.parse(bodyText);
    this.backendCalls.push({ method, path: parsed.pathname, query: parsed.search, body });
    return Promise.resolve(this.route(method, parsed, body));
  }

  private route(method: string, url: URL, body: unknown): Response {
    if (method === 'GET' && url.pathname === '/bot/admin/v1/notices') {
      if (this.rawFeed !== undefined) return Response.json(this.rawFeed);
      const limit = Number(url.searchParams.get('limit'));
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return this.problem(422, 'VALIDATION_FAILED');
      const waiting = this.feedItems
        .filter((item) => Number(item.position) > (this.acked[String(item.stream)] ?? 0))
        .slice(0, limit);
      for (const item of waiting) {
        const stream = String(item.stream);
        this.offered[stream] = Math.max(this.offered[stream] ?? 0, Number(item.position));
      }
      return Response.json({ notices: waiting });
    }
    if (method === 'POST' && url.pathname === '/bot/admin/v1/notices/ack') {
      if (this.loseAcks > 0) {
        this.loseAcks -= 1;
        return this.problem(503, 'UNAVAILABLE');
      }
      const positions = (body as { positions?: Record<string, unknown> } | undefined)?.positions;
      if (positions === undefined || Object.keys(positions).length === 0) return this.problem(422, 'VALIDATION_FAILED');
      for (const [stream, position] of Object.entries(positions)) {
        const back = (this.acked[stream] ?? 0) > Number(position);
        const past = Number(position) > (this.offered[stream] ?? 0);
        if (!/^[a-z_]{1,32}$/.test(stream) || !Number.isInteger(position) || back || past) {
          return this.problem(422, 'VALIDATION_FAILED');
        }
      }
      this.acks.push(positions);
      for (const [stream, position] of Object.entries(positions)) this.acked[stream] = Number(position);
      return new Response(null, { status: 204 });
    }
    return this.problem(404, 'NOT_FOUND');
  }
}
