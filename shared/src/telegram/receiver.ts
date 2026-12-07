// The two ways a bot receives updates. Long polling: the bot asks Telegram, so it needs no open port at all (the default, and
// the safest). Webhook: Telegram posts to a public HTTPS address, checked by a secret header.
import type { Logger } from '../log';
import { RecentIds } from '../limits';
import { secretsEqual } from '../secrets';
import type { TelegramApi } from './api';
import { TelegramError } from './api';
import { type TelegramUpdate, updateSchema } from './types';

/** What the bot does with one update; it must not throw (the dispatcher of the bot catches its own errors). */
export type UpdateSink = (update: TelegramUpdate) => void;

const POLL_SECONDS = 50;
const MAX_BACKOFF_MS = 30_000;

/**
 * Receives updates by long polling.
 *
 * Why: no inbound connection is needed, so the bot has no public surface. Each update is handed to the sink once; the next
 * call confirms it to Telegram whether or not its handling has finished (at most once: after a crash a tap is lost, never
 * repeated, which is the right side to err on for a bot that can place orders).
 */
export class Poller {
  private readonly stopper = new AbortController();
  private running: Promise<void> | undefined;
  private readonly logger: Logger;

  constructor(
    private readonly api: TelegramApi,
    private readonly sink: UpdateSink,
    logger: Logger,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.logger = logger.child('poller');
  }

  /** Starts the loop. A webhook left over from another mode is removed first, since Telegram refuses polling beside one. */
  async start(): Promise<void> {
    await this.api.deleteWebhook();
    this.running = this.loop();
  }

  /** Stops the loop and waits for the open call to end. */
  async stop(): Promise<void> {
    this.stopper.abort();
    await this.running;
  }

  private async loop(): Promise<void> {
    let offset: number | undefined;
    let failures = 0;
    while (!this.stopper.signal.aborted) {
      try {
        const updates = await this.api.getUpdates(offset, POLL_SECONDS, this.stopper.signal);
        failures = 0;
        for (const { updateId, update } of updates) {
          offset = updateId + 1;
          if (update) this.sink(update);
        }
      } catch (error) {
        if (this.stopper.signal.aborted) return;
        failures += 1;
        // 409: another process polls with the same token. Two bots on one token would each see half of the updates.
        const conflict = error instanceof TelegramError && error.code === 409;
        const wait = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(failures, 5)) * (0.5 + Math.random() / 2);
        this.logger[conflict ? 'error' : 'warn'](
          conflict
            ? 'Another process is reading updates with this bot token. Only one may run.'
            : 'Reading updates failed; trying again.',
          { error, failures, waitMs: Math.round(wait) },
        );
        await this.sleep(wait);
      }
    }
  }
}

/** The header Telegram sends the webhook secret in. */
export const WEBHOOK_SECRET_HEADER = 'x-telegram-bot-api-secret-token';

/** The largest update body accepted. A real update is a few kilobytes. */
const MAX_WEBHOOK_BYTES = 256 * 1024;

/**
 * Makes the HTTP handler of the webhook.
 *
 * Why: the address is public, so everything about a request is checked before its body is trusted: the method, the secret
 * header (compared in constant time), the size, the JSON and the shape. A request that fails any check gets a bare status and
 * no detail. A valid update is answered 200 at once and handled after the answer, so Telegram never waits for the backend;
 * an update id seen before is acknowledged and dropped.
 *
 * @param secret the secret registered with `setWebhook`
 * @param sink what handles an update
 * @param logger the logger
 * @returns a function from a request to a response
 */
export function createWebhookHandler(
  secret: string,
  sink: UpdateSink,
  logger: Logger,
): (request: Request) => Promise<Response> {
  const seen = new RecentIds();
  const log = logger.child('webhook');
  return async (request) => {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const given = request.headers.get(WEBHOOK_SECRET_HEADER);
    if (given === null || !secretsEqual(given, secret)) {
      log.warn('A webhook request without the right secret was refused.');
      return new Response(null, { status: 401 });
    }
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared > MAX_WEBHOOK_BYTES) return new Response(null, { status: 413 });
    let body: unknown;
    try {
      const text = await request.text();
      if (text.length > MAX_WEBHOOK_BYTES) return new Response(null, { status: 413 });
      body = JSON.parse(text);
    } catch {
      return new Response(null, { status: 400 });
    }
    const parsed = updateSchema.safeParse(body);
    // An update of a shape the bot does not read is acknowledged, or Telegram would send it again for a day.
    if (!parsed.success) return new Response(null, { status: 200 });
    if (seen.add(parsed.data.update_id)) sink(parsed.data);
    return new Response(null, { status: 200 });
  };
}

/**
 * The secret format `setWebhook` accepts.
 *
 * @param value a candidate secret
 * @returns true for 32 to 256 characters of `A-Z a-z 0-9 _ -` (Telegram allows from 1; this program asks for at least 32)
 */
export function isWebhookSecret(value: string): boolean {
  return /^[A-Za-z0-9_-]{32,256}$/.test(value);
}
