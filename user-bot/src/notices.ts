// The notice feed: what the shop wants to tell people (an order finished, a price changed, an announcement). The backend
// keeps two streams (finished orders, inbox notices) and decides who gets what; the bot asks for what is waiting, sends it in
// order and reports how far it got in each stream. A notice that could not be sent because Telegram was slow stops its stream
// there and is offered again, a few times; one whose chat blocked the bot, or that Telegram will never accept, is passed over.
// Delivery is at least once: if the bot stops between a send and its report, that notice is sent again.
import { type Logger, type TelegramApi, TelegramError } from '@gsm-bots/shared';
import type { BackendClient } from './backend/client';
import type { Notice, NoticeStream } from './backend/schemas';
import { shopUrl } from './bot/links';
import { type Screen, inboxNoticeScreen, orderNoticeScreen } from './bot/screens';

const BATCH = 50;
const MAX_BACKOFF_MS = 60_000;
/** Rounds one notice may fail for a passing reason before it is given up, so one bad notice cannot hold its stream for ever. */
const MAX_TRIES = 5;

/**
 * Turns a notice into a message.
 *
 * @param notice a notice of the feed
 * @param shopOrigin the origin of the shop, for the notice's link
 * @returns the message, or `undefined` when the notice carries nothing that can be shown
 */
export function renderNotice(notice: Notice, shopOrigin: string): Screen | undefined {
  if (notice.stream === 'orders') return notice.order === null ? undefined : orderNoticeScreen(notice.order);
  if (notice.title === null || notice.body === null) return undefined;
  const url = shopUrl(shopOrigin, notice.link);
  return inboxNoticeScreen(notice.title, notice.body, url);
}

/** Sends the waiting notices, round after round. */
export class NoticeFeed {
  private readonly stopper = new AbortController();
  private running: Promise<void> | undefined;
  private readonly logger: Logger;

  constructor(
    private readonly deps: {
      readonly api: TelegramApi;
      readonly backend: BackendClient;
      readonly shopOrigin: string;
      readonly pollSeconds: number;
      readonly protectResults: boolean;
      readonly logger: Logger;
    },
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.logger = deps.logger.child('notices');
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

  /** How often the notice a stream is stuck on has failed, by stream. */
  private readonly stuck = new Map<NoticeStream, { position: number; tries: number }>();

  /**
   * One round: read, send, report.
   *
   * @returns how many notices were read (a full batch means more are waiting)
   */
  async round(): Promise<number> {
    const { api, backend } = this.deps;
    const notices = await backend.notices(BATCH);
    if (notices.length === 0) return 0;
    const done: { orders?: number; inbox?: number } = {};
    const halted = new Set<NoticeStream>();
    for (const notice of notices) {
      if (this.stopper.signal.aborted) break;
      // A stream is dealt with in its order: after a notice that must be tried again, nothing later of that stream is sent.
      if (halted.has(notice.stream)) continue;
      // A private chat has the id of its person. Anything else is not a chat this bot may write an account's news to.
      const screen = notice.chatId === notice.telegramUserId ? renderNotice(notice, this.deps.shopOrigin) : undefined;
      if (screen !== undefined) {
        try {
          const protect =
            this.deps.protectResults &&
            notice.stream === 'orders' &&
            notice.order !== null &&
            notice.order.result !== null;
          await api.sendMessage(notice.chatId, screen.html, {
            ...(screen.keyboard ? { keyboard: screen.keyboard } : {}),
            ...(protect ? { protect: true } : {}),
          });
        } catch (error) {
          if (error instanceof TelegramError && error.unreachableChat) {
            // The person blocked the bot: the backend stops offering their notices until they write again.
            await backend.setReachable(notice.telegramUserId, false).catch(() => undefined);
          } else if (error instanceof TelegramError && !error.retryable) {
            this.logger.error('Telegram will not accept a notice; it is given up.', { ...where(notice), error });
          } else if (this.triedTooOften(notice)) {
            this.logger.error('A notice failed too often; it is given up.', { ...where(notice), error });
          } else {
            this.logger.warn('A notice could not be sent now.', { ...where(notice), error });
            halted.add(notice.stream);
            continue;
          }
        }
      }
      done[notice.stream] = notice.position;
      if ((this.stuck.get(notice.stream)?.position ?? 0) <= notice.position) this.stuck.delete(notice.stream);
    }
    if (done.orders !== undefined || done.inbox !== undefined) await backend.ackNotices(done);
    return notices.length;
  }

  private triedTooOften(notice: Notice): boolean {
    const seen = this.stuck.get(notice.stream);
    const tries = seen?.position === notice.position ? seen.tries + 1 : 1;
    this.stuck.set(notice.stream, { position: notice.position, tries });
    return tries >= MAX_TRIES;
  }

  private async loop(): Promise<void> {
    let failures = 0;
    while (!this.stopper.signal.aborted) {
      let wait = this.deps.pollSeconds * 1000;
      try {
        const read = await this.round();
        failures = 0;
        if (read >= BATCH) wait = 200;
      } catch (error) {
        failures += 1;
        wait = Math.min(MAX_BACKOFF_MS, wait * 2 ** Math.min(failures, 5));
        this.logger.warn('A round of the notice feed failed.', { error, failures });
      }
      await Promise.race([
        this.sleep(wait),
        new Promise<void>((resolve) => this.stopper.signal.addEventListener('abort', () => resolve(), { once: true })),
      ]);
    }
  }
}

function where(notice: Notice): { stream: NoticeStream; position: number } {
  return { stream: notice.stream, position: notice.position };
}
