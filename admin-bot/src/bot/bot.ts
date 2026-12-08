// The admin bot's answers to what people write to it. The bot exists to post notices; it takes no orders. So this file is
// small on purpose:
// - In a configured chat it answers `/start`, `/help` and `/status` (which name the kinds THAT chat gets), and nothing else.
//   It never repeats what was written.
// - In any other chat it says one fixed sentence, at most once a day per chat, and nothing else.
// - `/id` tells the id of the chat it was asked in, in any chat (an id is no secret, and the owner needs it to configure the
//   bot), at most once a minute per chat.
// - Nothing here asks the backend anything, and no answer carries data of the shop.
import {
  KeyedSerialQueue,
  type Logger,
  RateLimiter,
  type TelegramApi,
  TelegramError,
  type TelegramUpdate,
  userTag,
} from '@gsm-bots/shared';
import type { Config, NotifyChat } from '../config';
import type { FeedStatus } from '../notices';
import { type Screen, helpScreen, idScreen, privateScreen, statusScreen } from './screens';

/** What the bot is built from. */
export interface AdminBotDeps {
  readonly api: TelegramApi;
  readonly config: { readonly notify: Pick<Config['notify'], 'chats'> };
  readonly logger: Logger;
  /** The bot's own username, without `@` (commands may be written `/status@name`). */
  readonly username: string;
  /** A secret of the installation that the chat tags of the log are made with. */
  readonly logSalt: string;
  /** How the notice feed is doing, for `/status`. */
  readonly status: () => FeedStatus;
  /** Told when a configured chat shows a sign of life, so a chat that was unreachable is tried again at once. */
  readonly onChatSeen?: (chatId: number) => void;
  readonly now?: () => number;
}

/** The most chats the limits remember at once; the oldest are forgotten first. */
const MAX_CHATS_REMEMBERED = 10_000;

/** The bot of the shop's staff notices, as far as incoming messages go. */
export class AdminBot {
  private readonly queue = new KeyedSerialQueue(5);
  /** The configured chats by id. */
  private readonly chats: ReadonlyMap<number, NotifyChat>;
  /** Answers to commands in one configured chat: a small burst, then one every ten seconds. */
  private readonly commandLimit: RateLimiter;
  /** The "private" sentence: once a day per chat. */
  private readonly privateLimit: RateLimiter;
  /** The answer to `/id`: once a minute per chat. */
  private readonly idLimit: RateLimiter;
  private readonly logger: Logger;

  constructor(private readonly deps: AdminBotDeps) {
    const now = deps.now ?? Date.now;
    this.chats = new Map(deps.config.notify.chats.map((chat) => [chat.id, chat]));
    this.commandLimit = new RateLimiter({ capacity: 5, refillPerSecond: 1 / 10 }, now);
    this.privateLimit = new RateLimiter(
      { capacity: 1, refillPerSecond: 1 / 86_400, maxKeys: MAX_CHATS_REMEMBERED },
      now,
    );
    this.idLimit = new RateLimiter({ capacity: 1, refillPerSecond: 1 / 60, maxKeys: MAX_CHATS_REMEMBERED }, now);
    this.logger = deps.logger.child('bot');
  }

  /**
   * Takes one update. Returns at once: what to answer is decided here, without any call, and the answer (when there is one)
   * is queued behind the earlier answers to the same chat.
   *
   * @param update an update that passed the schema
   */
  readonly handle = (update: TelegramUpdate): void => {
    if (update.my_chat_member) {
      const { chat, new_chat_member: member } = update.my_chat_member;
      // The bot was let back into a configured chat: its notices are tried again at once.
      if (this.chats.has(chat.id) && member.status !== 'kicked' && member.status !== 'left') {
        this.deps.onChatSeen?.(chat.id);
      }
      return;
    }
    // The bot sends no button that calls back, so a button press is never its own: it gets no answer.
    const message = update.message;
    if (message === undefined) return;
    const from = message.from;
    if (from === undefined || from.is_bot) return;
    const chat = message.chat;
    if (chat.type === 'channel') return;

    const command = this.commandOf(message.text?.trim());
    const key = String(chat.id);
    const configured = this.chats.get(chat.id);
    if (configured) this.deps.onChatSeen?.(chat.id);

    let answer: Screen | undefined;
    if (command === 'id') {
      if (this.idLimit.take(key).allowed) answer = idScreen(chat.id);
    } else if (!configured) {
      // The talk of a group is not addressed to the bot: there only a command gets the sentence.
      const addressed = chat.type === 'private' || command !== undefined;
      if (addressed && this.privateLimit.take(key).allowed) answer = privateScreen();
    } else if (command === 'start' || command === 'help') {
      if (this.commandLimit.take(key).allowed) answer = helpScreen(configured);
    } else if (command === 'status') {
      if (this.commandLimit.take(key).allowed) {
        answer = statusScreen({ kinds: configured.kinds, later: configured.later, ...this.deps.status() });
      }
    }
    // Everything else, in a configured chat too, gets no answer: the bot never repeats or comments what people write.
    if (answer === undefined) return;

    const screen = answer;
    const tag = userTag(chat.id, this.deps.logSalt);
    const queued = this.queue.push(
      key,
      () => this.say(chat.id, tag, screen),
      (error) => this.logger.error('An answer could not be sent.', { chat: tag, error }),
    );
    if (!queued) this.logger.warn('A chat has too many answers waiting; one was dropped.', { chat: tag });
  };

  /** Resolves when every queued answer has been sent (shutdown and tests). */
  idle(): Promise<void> {
    return this.queue.idle();
  }

  /** Reads `/name` or `/name@thisbot`; a command addressed to another bot is not one. What follows the name is not read. */
  private commandOf(text: string | undefined): string | undefined {
    if (text === undefined) return undefined;
    const match = /^\/([a-z0-9_]{1,32})(?:@([A-Za-z0-9_]{1,64}))?(?:\s[\s\S]*)?$/.exec(text);
    if (!match) return undefined;
    if (match[2] !== undefined && match[2].toLowerCase() !== this.deps.username.toLowerCase()) return undefined;
    return match[1];
  }

  private async say(chatId: number, tag: string, screen: Screen): Promise<void> {
    try {
      await this.deps.api.sendMessage(chatId, screen.html);
    } catch (error) {
      if (!(error instanceof TelegramError)) throw error;
      // The chat blocked the bot or Telegram is slow: an answer to a command is not worth more than a line.
      this.logger.warn('Telegram refused an answer of the bot.', { chat: tag, code: error.code });
    }
  }
}
