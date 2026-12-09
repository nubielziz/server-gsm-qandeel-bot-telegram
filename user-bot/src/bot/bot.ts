// The user bot: what happens when a person sends a message or presses a button.
//
// The rules every path follows:
// - Only private chats, only people (never another bot), and the sender must be the owner of the chat.
// - A person is limited (a burst, then a steady rate) before anything is done for them, and their updates run one at a time.
// - The bot knows nobody: each action asks the backend with the Telegram user id, and the backend answers for the connected
//   account or refuses. Nothing a button carries is trusted.
// - An order is placed only by the Confirm button of a summary the person was shown, with one idempotency key per summary,
//   so a second press, a retry or a redelivered update can never place or charge it twice.
import {
  KeyedSerialQueue,
  type Logger,
  RateLimiter,
  type TelegramApi,
  type TelegramCallbackQuery,
  TelegramError,
  type TelegramMessage,
  type TelegramUpdate,
  type TelegramVoice,
  userTag,
} from '@gsm-bots/shared';
import { BackendError, type BackendClient, type OrderInput } from '../backend/client';
import type { Quote, ServiceDetail } from '../backend/schemas';
import type { Config, VoiceConfig } from '../config';
import { ServiceFinder } from '../search/finder';
import { opusSeconds } from '../voice/ogg';
import { TranscribeError, type Transcriber } from '../voice/transcriber';
import { type Action, decode } from './callbacks';
import { MAX_ANSWER_LENGTH, checkAnswer, matchingOptions } from './fields';
import { formatMoney } from './money';
import {
  PAGE_SIZE,
  type Screen,
  TEXT,
  balanceScreen,
  cancelAskScreen,
  categoriesScreen,
  confirmScreen,
  covered,
  connectScreen,
  connectedScreen,
  fieldScreen,
  helpScreen,
  insufficientScreen,
  keptLinkScreen,
  linkRefusedScreen,
  moveLinkScreen,
  menuScreen,
  noteScreen,
  shopOnlyScreen,
  orderScreen,
  ordersScreen,
  placedScreen,
  quantityScreen,
  searchScreen,
  serviceScreen,
  servicesScreen,
  uncertainScreen,
  unlinkAskScreen,
  voiceTooLong,
} from './screens';
import { DraftStore, type OrderDraft, randomHex } from './state';

/** The search by voice note: the speech service and the limits of its use. */
export interface VoiceDeps {
  readonly transcriber: Transcriber;
  readonly settings: Pick<VoiceConfig, 'maxSeconds' | 'perMinute' | 'perDay' | 'perHourAll' | 'onlyUserIds'>;
}

/** What the bot is built from. */
export interface UserBotDeps {
  readonly api: TelegramApi;
  readonly backend: BackendClient;
  readonly config: Pick<Config, 'shop' | 'limits' | 'protectResults'>;
  readonly logger: Logger;
  /** The bot's own username, without `@` (commands may be written `/start@name`). */
  readonly username: string;
  /** A secret of the installation that the user tags of the log are made with. */
  readonly logSalt: string;
  /** Absent when the search by voice note is switched off: a voice note is then answered like any other non-text message. */
  readonly voice?: VoiceDeps;
  /**
   * The search with its paid steps (a language model, the meaning index, a rerank model). Absent: the backend's search by
   * words alone. The steps are used only for the people who may search by voice.
   */
  readonly finder?: Pick<ServiceFinder, 'find' | 'reads'>;
  readonly now?: () => number;
}

/** Where an answer goes: the chat, and the message to rewrite when the person pressed a button on it. */
interface Turn {
  readonly userId: number;
  readonly chatId: number;
  /** Set for a button press: the answer replaces the message the button was on. */
  readonly messageId?: number;
  readonly tag: string;
}

/** The shape of a connect code: what the backend issues is 43 base64url characters; anything else is not asked about. */
const LINK_TOKEN = /^[A-Za-z0-9_-]{32,64}$/;
/** How long a question to move a connected chat can be answered: the life of the code it holds. */
const PENDING_MOVE_MS = 10 * 60_000;
/** The most questions remembered at once (each holds one code); the oldest go first. */
const MAX_PENDING_MOVES = 10_000;

/** A connect link of another account, held until the person answers the question to move their chat. */
interface PendingMove {
  readonly token: string;
  readonly chatId: number;
  readonly username?: string;
  readonly firstName?: string;
  readonly until: number;
}
/** A message that is only digits (an IMEI, an order number), with an optional `#`. */
const LOOKUP = /^#?(\d{1,17})$/;
const SEARCH_LIMIT = 10;
/** The most characters of typed search words sent to the backend (its own limit). */
const MAX_SEARCH_WORDS = 300;
/**
 * The most bytes of a voice note that are downloaded. Telegram records voice as Opus at a few kilobytes a second, so a
 * minute is far under this; a larger file is not a voice note of the allowed length, whatever its `duration` says.
 */
const MAX_VOICE_BYTES = 1_000_000;

/**
 * The most bytes downloaded of a voice note of at most `maxSeconds`: Telegram records voice as Opus at a few kilobytes a second, so
 * eight kilobytes a second plus the headers is generous, and the absolute ceiling stays.
 */
function voiceByteCap(maxSeconds: number): number {
  return Math.min(MAX_VOICE_BYTES, 16_384 + maxSeconds * 8_192);
}
/** The most voice notes worked on at the same moment, by all people together. */
const MAX_VOICE_AT_ONCE = 8;
/** The most people remembered as having been told where a voice note is sent. */
const MAX_VOICE_NOTICED = 50_000;

/** The bot of the shop's accounts. */
export class UserBot {
  private readonly queue = new KeyedSerialQueue(5);
  private readonly drafts: DraftStore;
  private readonly userLimit: RateLimiter;
  private readonly orderLimit: RateLimiter;
  private readonly linkLimit: RateLimiter;
  /**
   * A connect link waiting for the person to say whether to move their connected chat (decision 105 of the backend), by Telegram
   * user. The code lives ten minutes on the backend; the question as long. Only the person who sent the link can answer it.
   */
  private readonly pendingMoves = new Map<number, PendingMove>();
  /** One "too fast" note per person every half minute, so the note itself cannot be used to make the bot spam. */
  private readonly noteLimit: RateLimiter;
  /** Voice notes: per person a minute and a day, and of everybody together an hour (the ceiling of the speech bill). */
  private readonly voiceMinute: RateLimiter | undefined;
  private readonly voiceDay: RateLimiter | undefined;
  private readonly voiceAll: RateLimiter | undefined;
  private voiceActive = 0;
  /** Who was told, since this process started, that their words are read by services outside the shop. */
  private readonly voiceNoticed = new Set<number>();
  private readonly finder: Pick<ServiceFinder, 'find' | 'reads'>;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly connectUrl: string;
  private readonly walletUrl: string;

  constructor(private readonly deps: UserBotDeps) {
    const now = deps.now ?? Date.now;
    this.drafts = new DraftStore(now);
    const { limits } = deps.config;
    this.userLimit = new RateLimiter({ capacity: limits.userBurst, refillPerSecond: limits.userPerSecond }, now);
    this.orderLimit = new RateLimiter(
      { capacity: limits.ordersPerHour, refillPerSecond: limits.ordersPerHour / 3600 },
      now,
    );
    this.linkLimit = new RateLimiter(
      { capacity: limits.linkAttemptsPerHour, refillPerSecond: limits.linkAttemptsPerHour / 3600 },
      now,
    );
    this.noteLimit = new RateLimiter({ capacity: 1, refillPerSecond: 1 / 30 }, now);
    this.now = now;
    const voice = deps.voice?.settings;
    this.voiceMinute =
      voice && new RateLimiter({ capacity: voice.perMinute, refillPerSecond: voice.perMinute / 60 }, now);
    this.voiceDay = voice && new RateLimiter({ capacity: voice.perDay, refillPerSecond: voice.perDay / 86_400 }, now);
    this.voiceAll =
      voice && new RateLimiter({ capacity: voice.perHourAll, refillPerSecond: voice.perHourAll / 3600 }, now);
    this.logger = deps.logger.child('bot');
    this.finder =
      deps.finder ??
      new ServiceFinder({
        backend: deps.backend,
        steps: {},
        typed: false,
        limits: { perMinute: 1, perHourAll: 1 },
        logger: deps.logger,
        now,
      });
    this.connectUrl = `${deps.config.shop.origin}${deps.config.shop.connectPath}`;
    this.walletUrl = `${deps.config.shop.origin}/en/account/wallet`;
  }

  /**
   * Takes one update. Returns at once: the work is queued behind the person's earlier updates.
   *
   * @param update an update that passed the schema
   */
  readonly handle = (update: TelegramUpdate): void => {
    if (update.my_chat_member) {
      const { chat, from, new_chat_member: member } = update.my_chat_member;
      if (chat.type !== 'private' || chat.id !== from.id) return;
      // In a private chat this update means one thing: the person blocked the bot, or let it back in.
      this.enqueue(from.id, () => this.reachability(from.id, member.status !== 'kicked'));
      return;
    }
    if (update.message) {
      const message = update.message;
      const from = message.from;
      if (from === undefined || from.is_bot) return;
      // Nothing is said in a group or a channel: an account must never be read out where others can see it.
      if (message.chat.type !== 'private' || message.chat.id !== from.id) return;
      const turn: Turn = { userId: from.id, chatId: message.chat.id, tag: userTag(from.id, this.deps.logSalt) };
      if (!this.admit(turn)) return;
      this.enqueue(from.id, () => this.guarded(turn, () => this.onMessage(turn, message)));
      return;
    }
    if (update.callback_query) {
      const press = update.callback_query;
      const chat = press.message?.chat;
      if (press.from.is_bot || chat === undefined || chat.type !== 'private' || chat.id !== press.from.id) {
        void this.deps.api.answerCallbackQuery(press.id);
        return;
      }
      const turn: Turn = {
        userId: press.from.id,
        chatId: chat.id,
        ...(press.message ? { messageId: press.message.message_id } : {}),
        tag: userTag(press.from.id, this.deps.logSalt),
      };
      if (!this.admit(turn, press.id)) return;
      this.enqueue(press.from.id, () => this.guarded(turn, () => this.onPress(turn, press)));
    }
  };

  /** Resolves when every queued update has been handled (shutdown and tests). */
  idle(): Promise<void> {
    return this.queue.idle();
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // Gate, queue and errors

  /** Applies the person's rate limit; tells them once when they are over it. */
  private admit(turn: Turn, pressId?: string): boolean {
    if (this.userLimit.take(String(turn.userId)).allowed) return true;
    if (pressId !== undefined) {
      void this.deps.api.answerCallbackQuery(pressId, TEXT.tooFast);
    } else if (this.noteLimit.take(String(turn.userId)).allowed) {
      void this.deps.api.sendMessage(turn.chatId, noteScreen(TEXT.tooFast, false).html).catch(() => undefined);
    }
    return false;
  }

  private enqueue(userId: number, task: () => Promise<void>): void {
    const queued = this.queue.push(String(userId), task, (error) => {
      this.logger.error('An update could not be handled.', { error });
    });
    if (!queued) this.logger.warn('A person has too many updates waiting; one was dropped.');
  }

  /** Runs a handler and turns what it throws into a message for the person. */
  private async guarded(turn: Turn, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      try {
        await this.explain(turn, error);
      } catch (inner) {
        this.logger.warn('The error message could not be sent.', { user: turn.tag, error: inner });
      }
    }
  }

  private async explain(turn: Turn, error: unknown): Promise<void> {
    if (error instanceof BackendError) {
      switch (error.code) {
        case 'NOT_LINKED':
          this.drafts.clear(turn.userId);
          return this.show(turn, connectScreen(this.connectUrl));
        case 'ACCOUNT_SUSPENDED':
          this.drafts.clear(turn.userId);
          return this.show(turn, noteScreen(TEXT.suspended, false));
        case 'RANK_NOT_ALLOWED':
          // The rank of this account orders at the shop's checkout: the chat has no catalogue or order list for it.
          this.drafts.clear(turn.userId);
          return this.show(turn, shopOnlyScreen(undefined, this.deps.config.shop.origin));
        case 'RATE_LIMITED':
          return this.show(turn, noteScreen(TEXT.tooFast));
        case 'NOT_FOUND':
          return this.show(turn, noteScreen(TEXT.notFound));
        default:
          this.logger.warn('The backend refused a request of the bot.', {
            user: turn.tag,
            code: error.code,
            status: error.status,
          });
          return this.show(turn, noteScreen(TEXT.failed));
      }
    }
    if (error instanceof TelegramError) {
      if (error.unreachableChat) {
        await this.reachability(turn.userId, false);
        return;
      }
      this.logger.warn('Telegram refused a message of the bot.', { user: turn.tag, error });
      return;
    }
    this.logger.error('A handler of the bot failed.', { user: turn.tag, error });
    await this.show(turn, noteScreen(TEXT.failed));
  }

  /** Sends a screen: in place of the message whose button was pressed, or as a new message. */
  private async show(
    turn: Turn,
    screen: Screen,
    options: { readonly fresh?: boolean; readonly protect?: boolean } = {},
  ): Promise<void> {
    const { api } = this.deps;
    if (turn.messageId !== undefined && options.fresh !== true && options.protect !== true) {
      try {
        await api.editMessageText(turn.chatId, turn.messageId, screen.html, screen.keyboard);
        return;
      } catch (error) {
        // A message too old to edit, or deleted by the person: send a new one instead.
        if (!(error instanceof TelegramError) || error.code !== 400) throw error;
      }
    }
    await api.sendMessage(turn.chatId, screen.html, {
      ...(screen.keyboard ? { keyboard: screen.keyboard } : {}),
      ...(options.protect ? { protect: true } : {}),
    });
  }

  private async reachability(userId: number, reachable: boolean): Promise<void> {
    if (!reachable) this.drafts.clear(userId);
    try {
      await this.deps.backend.setReachable(userId, reachable);
    } catch (error) {
      // A person who never connected an account has nothing to mark.
      if (!(error instanceof BackendError) || error.code !== 'NOT_LINKED') {
        this.logger.warn('The reachability of a chat could not be saved.', { error });
      }
    }
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // Messages

  private async onMessage(turn: Turn, message: TelegramMessage): Promise<void> {
    if (message.voice !== undefined) return this.onVoice(turn, message.voice);
    const text = message.text?.trim();
    if (text === undefined || text === '') return this.show(turn, noteScreen(TEXT.textOnly));

    const command = this.commandOf(text);
    if (command) return this.onCommand(turn, command.name, command.rest, message);

    const draft = this.drafts.get(turn.userId);
    if (draft) return this.onDraftText(turn, draft, text);

    const lookup = LOOKUP.exec(text);
    if (lookup) return this.findOrders(turn, lookup[1]!);
    return this.show(turn, noteScreen(TEXT.unknown));
  }

  /** Reads `/name` or `/name@thisbot` with the rest of the line; a command addressed to another bot is not one. */
  private commandOf(text: string): { readonly name: string; readonly rest: string } | undefined {
    const match = /^\/([a-z0-9_]{1,32})(?:@([A-Za-z0-9_]{1,64}))?(?:\s+([\s\S]*))?$/.exec(text);
    if (!match) return undefined;
    if (match[2] !== undefined && match[2].toLowerCase() !== this.deps.username.toLowerCase()) return undefined;
    return { name: match[1]!, rest: (match[3] ?? '').trim() };
  }

  private async onCommand(turn: Turn, name: string, rest: string, message: TelegramMessage): Promise<void> {
    const { backend } = this.deps;
    switch (name) {
      case 'start':
        if (rest !== '') return this.connect(turn, rest, message);
        return this.show(turn, menuScreen(await backend.account(turn.userId), this.deps.config.shop.origin));
      case 'menu':
        this.drafts.clear(turn.userId);
        return this.show(turn, menuScreen(await backend.account(turn.userId), this.deps.config.shop.origin));
      case 'balance':
        return this.show(turn, balanceScreen(await backend.account(turn.userId), this.walletUrl));
      case 'orders':
        return this.showOrders(turn, 0);
      case 'order':
      case 'services':
        this.drafts.clear(turn.userId);
        return this.showCategories(turn, 0);
      case 'find':
        this.drafts.clear(turn.userId);
        return this.findServices(turn, rest);
      case 'help':
        return this.show(turn, helpScreen(this.deps.config.shop.origin, this.voiceOpenTo(turn.userId)));
      case 'cancel':
        return this.abandon(turn);
      case 'unlink':
        // Asked first: a mistyped command should not cut the connection.
        await backend.account(turn.userId);
        return this.show(turn, unlinkAskScreen());
      default:
        return this.show(turn, noteScreen(TEXT.unknown));
    }
  }

  /** Connects this Telegram user to the account a connect link of the shop was made for. */
  private async connect(turn: Turn, token: string, message: TelegramMessage): Promise<void> {
    const key = String(turn.userId);
    if (!this.linkLimit.take(key).allowed) return this.show(turn, noteScreen(TEXT.tooManyLinks, false));
    if (!LINK_TOKEN.test(token)) return this.show(turn, linkRefusedScreen(this.connectUrl));
    const from = message.from;
    try {
      const claimed = await this.deps.backend.claimLink({
        token,
        telegramUserId: turn.userId,
        chatId: turn.chatId,
        ...(from?.username !== undefined ? { username: from.username } : {}),
        ...(from?.first_name !== undefined ? { firstName: from.first_name } : {}),
      });
      // A correct link is no guess: it does not count against the person.
      this.linkLimit.giveBack(key);
      this.drafts.clear(turn.userId);
      this.logger.info('A chat was connected to an account.', { user: turn.tag, account: claimed.account.id });
      return await this.show(turn, connectedScreen(claimed.account.name));
    } catch (error) {
      if (error instanceof BackendError && error.code === 'ALREADY_LINKED') {
        // The chat is connected to another account: nothing moved and the code is not spent. Ask first (decision 105).
        this.linkLimit.giveBack(key);
        this.rememberMove(turn.userId, {
          token,
          chatId: turn.chatId,
          ...(from?.username !== undefined ? { username: from.username } : {}),
          ...(from?.first_name !== undefined ? { firstName: from.first_name } : {}),
          until: this.now() + PENDING_MOVE_MS,
        });
        return this.show(
          turn,
          moveLinkScreen(error.problem?.currentAccount ?? 'another account', error.problem?.newAccount ?? 'this link'),
        );
      }
      if (error instanceof BackendError && (error.code === 'TOKEN_INVALID' || error.status === 422)) {
        this.logger.warn('A connect link was refused.', { user: turn.tag });
        return this.show(turn, linkRefusedScreen(this.connectUrl));
      }
      throw error;
    }
  }

  /** Holds a connect link until its person answers the question to move their chat; the oldest questions go when there are too many. */
  private rememberMove(userId: number, move: PendingMove): void {
    const now = this.now();
    for (const [id, held] of this.pendingMoves) if (held.until <= now) this.pendingMoves.delete(id);
    this.pendingMoves.delete(userId);
    while (this.pendingMoves.size >= MAX_PENDING_MOVES) {
      const oldest = this.pendingMoves.keys().next().value;
      if (oldest === undefined) break;
      this.pendingMoves.delete(oldest);
    }
    this.pendingMoves.set(userId, move);
  }

  /** Moves the chat to the account of the held link, after the person pressed Move. */
  private async moveLink(turn: Turn, answer: (text?: string) => Promise<void>): Promise<void> {
    const move = this.pendingMoves.get(turn.userId);
    this.pendingMoves.delete(turn.userId);
    if (move === undefined || move.until <= this.now() || move.chatId !== turn.chatId) return answer(TEXT.staleButton);
    try {
      const claimed = await this.deps.backend.claimLink({
        token: move.token,
        telegramUserId: turn.userId,
        chatId: move.chatId,
        ...(move.username !== undefined ? { username: move.username } : {}),
        ...(move.firstName !== undefined ? { firstName: move.firstName } : {}),
        replace: true,
      });
      this.drafts.clear(turn.userId);
      this.logger.info('A chat was moved to another account.', { user: turn.tag, account: claimed.account.id });
      return await this.show(turn, connectedScreen(claimed.account.name));
    } catch (error) {
      if (error instanceof BackendError && (error.code === 'TOKEN_INVALID' || error.status === 422)) {
        return this.show(turn, linkRefusedScreen(this.connectUrl));
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // Buttons

  private async onPress(turn: Turn, press: TelegramCallbackQuery): Promise<void> {
    const { api } = this.deps;
    let answered = false;
    const answer = async (text?: string): Promise<void> => {
      if (answered) return;
      answered = true;
      await api.answerCallbackQuery(press.id, text);
    };
    try {
      const action = press.data === undefined ? undefined : decode(press.data);
      if (action === undefined) return await answer(TEXT.staleButton);
      await this.onAction(turn, action, answer);
    } finally {
      await answer();
    }
  }

  private async onAction(turn: Turn, action: Action, answer: (text?: string) => Promise<void>): Promise<void> {
    const { backend } = this.deps;
    switch (action.kind) {
      case 'noop':
        return;
      case 'linkMove':
        return this.moveLink(turn, answer);
      case 'linkKeep':
        this.pendingMoves.delete(turn.userId);
        return this.show(turn, keptLinkScreen());
      case 'menu':
        this.drafts.clear(turn.userId);
        return this.show(turn, menuScreen(await backend.account(turn.userId), this.deps.config.shop.origin));
      case 'balance':
        return this.show(turn, balanceScreen(await backend.account(turn.userId), this.walletUrl));
      case 'help':
        return this.show(turn, helpScreen(this.deps.config.shop.origin, this.voiceOpenTo(turn.userId)));
      case 'orders':
        return this.showOrders(turn, action.page);
      case 'order':
        return this.showOrder(turn, action.orderId);
      case 'cancelAsk':
        return this.show(turn, cancelAskScreen(action.orderId));
      case 'cancelDo':
        return this.cancelOrder(turn, action.orderId);
      case 'categories':
        this.drafts.clear(turn.userId);
        return this.showCategories(turn, action.page);
      case 'category':
        return this.showCategory(turn, action.categoryId, action.page);
      case 'service':
        return this.show(
          turn,
          serviceScreen(await backend.service(turn.userId, action.serviceId), this.deps.config.shop.origin),
        );
      case 'buy':
        return this.startDraft(turn, action.serviceId);
      case 'abandon':
        return this.abandon(turn);
      case 'unlinkAsk':
        return this.show(turn, unlinkAskScreen());
      case 'unlinkDo':
        this.drafts.clear(turn.userId);
        await backend.unlink(turn.userId);
        this.logger.info('A chat was disconnected by its owner.', { user: turn.tag });
        return this.show(turn, noteScreen(TEXT.disconnected, false));
      case 'option':
      case 'optionPage':
      case 'skip':
      case 'quantity':
      case 'confirm': {
        const draft = this.drafts.get(turn.userId);
        // A button of an older form, or of a form that ran out: it does nothing.
        if (draft === undefined || draft.id !== action.draft) return answer(TEXT.expired);
        return this.onDraftAction(turn, draft, action, answer);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // Reading: orders and services

  private async showOrders(turn: Turn, page: number): Promise<void> {
    const start = page * PAGE_SIZE;
    const found = await this.deps.backend.orders(turn.userId, { start, end: start + PAGE_SIZE });
    await this.show(turn, ordersScreen(found.rows, found.total, page));
  }

  private async showOrder(turn: Turn, orderId: number): Promise<void> {
    const order = await this.deps.backend.order(turn.userId, orderId);
    // A result is a new message when protection is on: an edited message cannot become a protected one.
    const protect = this.deps.config.protectResults && order.result !== null;
    await this.show(turn, orderScreen(order), protect ? { protect: true } : {});
  }

  private async findOrders(turn: Turn, digits: string): Promise<void> {
    const found = await this.deps.backend.orders(turn.userId, { q: digits, start: 0, end: SEARCH_LIMIT });
    const only = found.rows.length === 1 ? found.rows[0] : undefined;
    if (only) return this.showOrder(turn, only.id);
    await this.show(turn, ordersScreen(found.rows, found.total, 0, `Orders matching ${digits}`));
  }

  private async cancelOrder(turn: Turn, orderId: number): Promise<void> {
    try {
      await this.deps.backend.cancelOrder(turn.userId, orderId);
    } catch (error) {
      if (error instanceof BackendError && error.status === 409) return this.show(turn, noteScreen(TEXT.cannotCancel));
      throw error;
    }
    this.logger.info('An order was cancelled from the chat.', { user: turn.tag, order: orderId });
    await this.show(turn, noteScreen(TEXT.cancelled));
  }

  private async showCategories(turn: Turn, page: number): Promise<void> {
    await this.show(turn, categoriesScreen(await this.deps.backend.categories(turn.userId), page));
  }

  private async showCategory(turn: Turn, categoryId: number, page: number): Promise<void> {
    const start = page * PAGE_SIZE;
    const found = await this.deps.backend.services(turn.userId, { categoryId, start, end: start + PAGE_SIZE });
    const title = found.rows[0]?.category.name ?? 'Services';
    await this.show(
      turn,
      servicesScreen(title, found.rows, found.total, page, (to) => ({ kind: 'category', categoryId, page: to })),
    );
  }

  /**
   * `/find` and the words: searched by the finder, which reads them by meaning for the people the paid steps are open to.
   * What was typed, and what a model made of it, is text from outside: a search query, shown escaped, never in the log.
   */
  private async findServices(turn: Turn, words: string): Promise<void> {
    const q = words.replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_WORDS).trim();
    if (q.length < 2) return this.show(turn, noteScreen(TEXT.findHint));
    const paid = this.finder.reads && this.voiceOpenTo(turn.userId);
    // Only a connected account that may be used spends the shop's money on the paid steps, as for a voice note (`NOT_LINKED` shows
    // the connect screen): a stranger must not use up the hourly budget every customer shares.
    if (paid) await this.deps.backend.account(turn.userId);
    if (paid) void this.deps.api.sendChatAction(turn.chatId);
    const found = await this.finder.find(turn.userId, { text: q, spoken: false, plain: !paid });
    const notice = found.read && this.firstNotice(turn.userId);
    const { lookingFor } = found;
    await this.show(
      turn,
      searchScreen(
        { words: q, spoken: false, notice, ...(lookingFor === undefined ? {} : { lookingFor }) },
        found.rows,
      ),
    );
  }

  /** True the first time since this process started that a person's words go to a model outside the shop. */
  private firstNotice(userId: number): boolean {
    if (this.voiceNoticed.has(userId)) return false;
    if (this.voiceNoticed.size >= MAX_VOICE_NOTICED) this.voiceNoticed.clear();
    this.voiceNoticed.add(userId);
    return true;
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // Voice search

  /** Whether this person may search by voice: the feature is on, and a trial list, when there is one, names them. */
  private voiceOpenTo(userId: number): boolean {
    const only = this.deps.voice?.settings.onlyUserIds;
    return this.deps.voice !== undefined && (only === undefined || only.has(userId));
  }

  /**
   * A voice note: the speech service turns it into text and the text is searched like `/find`.
   *
   * Why the order of the checks: nothing is downloaded and nothing is paid for until the note is short enough (by Telegram's
   * word), the chat is connected to an account that may be used, and the limits allow it. The download then counts the bytes
   * itself. What was heard is text from outside, and so is what a language model makes of it: both are shown escaped, sent to
   * the backend as search queries and nothing else, never written to the log, and never read as a command, an answer of an
   * order form or a confirmation.
   */
  private async onVoice(turn: Turn, note: TelegramVoice): Promise<void> {
    const voice = this.deps.voice;
    if (voice === undefined || !this.voiceOpenTo(turn.userId)) return this.show(turn, noteScreen(TEXT.textOnly));
    // A spoken word never fills in an order: a wrong IMEI heard is an order for the wrong phone.
    if (this.drafts.get(turn.userId)) return this.show(turn, noteScreen(TEXT.voiceInOrder, false));
    const byteCap = voiceByteCap(voice.settings.maxSeconds);
    if (note.duration > voice.settings.maxSeconds || (note.file_size ?? 0) > byteCap) {
      return this.show(turn, noteScreen(voiceTooLong(voice.settings.maxSeconds)));
    }
    // Only a connected account that may be used spends the shop's money on a transcription (`NOT_LINKED` shows the connect screen).
    await this.deps.backend.account(turn.userId);

    const key = String(turn.userId);
    if (!this.voiceMinute!.take(key).allowed) return this.show(turn, noteScreen(TEXT.voiceTooMany));
    if (!this.voiceDay!.take(key).allowed) {
      this.voiceMinute!.giveBack(key);
      return this.show(turn, noteScreen(TEXT.voiceTooMany));
    }
    if (this.voiceActive >= MAX_VOICE_AT_ONCE || !this.voiceAll!.take('all').allowed) {
      this.voiceMinute!.giveBack(key);
      this.voiceDay!.giveBack(key);
      this.logger.warn('Voice search is at its ceiling; a voice note was turned away.', { user: turn.tag });
      return this.show(turn, noteScreen(TEXT.voiceBusy));
    }

    const startedAt = this.now();
    let heard: string;
    this.voiceActive += 1;
    try {
      void this.deps.api.sendChatAction(turn.chatId);
      const audio = await this.deps.api.downloadFile(note.file_id, byteCap);
      // The message's duration is what the sender's app declared; the audio's own packets say how long it is, and that is what
      // the speech service bills. A note longer than allowed, or a file that is not Ogg Opus, is refused and costs no limit.
      const seconds = opusSeconds(audio);
      if (seconds === undefined || seconds > voice.settings.maxSeconds + 1) {
        this.voiceMinute!.giveBack(key);
        this.voiceDay!.giveBack(key);
        this.logger.warn('A voice note was refused by its real length.', {
          user: turn.tag,
          readable: seconds !== undefined,
        });
        return this.show(
          turn,
          noteScreen(seconds === undefined ? TEXT.voiceFailed : voiceTooLong(voice.settings.maxSeconds)),
        );
      }
      heard = await voice.transcriber.transcribe(audio);
    } catch (error) {
      if (error instanceof TelegramError) {
        if (error.code === 413) return this.show(turn, noteScreen(voiceTooLong(voice.settings.maxSeconds)));
        this.logger.warn('A voice note could not be downloaded.', { user: turn.tag, code: error.code });
        return this.show(turn, noteScreen(TEXT.voiceFailed));
      }
      if (error instanceof TranscribeError) {
        // The transcriber has logged the reason; the person's own limit is not spent on a failure of the service.
        this.voiceMinute!.giveBack(key);
        this.voiceDay!.giveBack(key);
        return this.show(turn, noteScreen(error.failure === 'limited' ? TEXT.voiceBusy : TEXT.voiceFailed));
      }
      throw error;
    } finally {
      this.voiceActive -= 1;
    }
    if (!/[\p{L}\p{N}]/u.test(heard)) return this.show(turn, noteScreen(TEXT.voiceNothing));

    // What the sentence means: the finder asks a language model for the phrases, the meaning index for the nearest names
    // and a rerank model for the order, as far as each is switched on. Never an action: like the transcript, what the
    // models answer goes to the search and nowhere else.
    const found = await this.finder.find(turn.userId, { text: heard, spoken: true });
    // The numbers of a search, never its words.
    this.logger.info('A voice note was searched.', {
      user: turn.tag,
      seconds: note.duration,
      ms: this.now() - startedAt,
      ...found.trace,
      results: found.rows.length,
    });
    const notice = this.firstNotice(turn.userId);
    const { lookingFor } = found;
    await this.show(
      turn,
      searchScreen(
        { words: heard, spoken: true, notice, ...(lookingFor === undefined ? {} : { lookingFor }) },
        found.rows,
      ),
    );
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // Ordering

  private async abandon(turn: Turn): Promise<void> {
    const had = this.drafts.get(turn.userId) !== undefined;
    this.drafts.clear(turn.userId);
    await this.show(turn, noteScreen(had ? TEXT.abandoned : 'There is no order in progress.'));
  }

  /** Opens the order form of a service. */
  private async startDraft(turn: Turn, serviceId: number): Promise<void> {
    const { backend } = this.deps;
    const [account, service] = await Promise.all([
      backend.account(turn.userId),
      backend.service(turn.userId, serviceId),
    ]);
    if (!account.canOrder || !service.orderable) {
      // The service page explains where the order is made and links to it.
      return this.show(turn, serviceScreen({ ...service, orderable: false }, this.deps.config.shop.origin));
    }
    const draft: OrderDraft = {
      id: randomHex(4),
      service,
      answers: {},
      quantity: defaultQuantity(service),
      step: { type: 'field', index: 0, page: 0 },
    };
    await this.advance(turn, draft, 0);
  }

  /** Moves a draft to the field at `index`, or past the fields to the quantity and the summary. */
  private async advance(turn: Turn, draft: OrderDraft, index: number): Promise<void> {
    if (index < draft.service.fields.length) {
      const next: OrderDraft = { ...draft, step: { type: 'field', index, page: 0 } };
      this.drafts.set(turn.userId, next);
      return this.show(turn, fieldScreen(next));
    }
    // A list of IMEIs is one order each: each of them has the quantity the service starts with.
    if (needsQuantity(draft.service) && draft.imeis === undefined && draft.step.type !== 'quantity') {
      const next: OrderDraft = { ...draft, step: { type: 'quantity' } };
      this.drafts.set(turn.userId, next);
      return this.show(turn, quantityScreen(next));
    }
    return this.summarize(turn, draft);
  }

  /** Shows the summary with a fresh confirmation. */
  private async summarize(turn: Turn, draft: OrderDraft, note?: string): Promise<void> {
    const { note: _old, quote: _stale, ...rest } = draft;
    let quote: Quote;
    try {
      // The backend prices exactly these answers (and, for a rank of the shop's checkout, prepares the checkout and checks them).
      quote = await this.deps.backend.quote(turn.userId, orderInput(draft));
    } catch (error) {
      if (!(error instanceof BackendError)) throw error;
      return this.quoteRefused(turn, draft, error);
    }
    const next: OrderDraft = {
      ...rest,
      quote,
      // A new nonce for every summary: the key of an order names exactly what the person saw when they pressed Confirm.
      step: { type: 'confirm', nonce: randomHex(16) },
      ...(note !== undefined ? { note } : {}),
    };
    this.drafts.set(turn.userId, next);
    await this.show(turn, confirmScreen(next, this.walletUrl, this.deps.config.shop.origin));
  }

  /** A quote that was refused: a wrong answer goes back to its field; anything else ends the form with the reason. */
  private async quoteRefused(turn: Turn, draft: OrderDraft, error: BackendError): Promise<void> {
    if (
      error.uncertain ||
      ['NOT_LINKED', 'ACCOUNT_SUSPENDED', 'RANK_NOT_ALLOWED', 'RATE_LIMITED'].includes(error.code)
    ) {
      throw error;
    }
    if (await this.backToField(turn, draft, error)) return;
    this.drafts.clear(turn.userId);
    this.logger.warn('A quote for the chat was refused.', { user: turn.tag, code: error.code });
    await this.show(turn, noteScreen(`This order cannot be placed: ${error.message}`));
  }

  /**
   * Shows the field a refusal names, with the backend's reason, so the person can answer it again.
   *
   * @returns whether the refusal named a field of this form
   */
  private async backToField(turn: Turn, draft: OrderDraft, error: BackendError): Promise<boolean> {
    if (error.code !== 'VALIDATION_FAILED' && error.code !== 'INVALID_IMEI') return false;
    const first = error.problem?.errors?.[0];
    if (first === undefined) return false;
    const key = /^inputs\.(.+)$/.exec(first.field)?.[1];
    const index =
      key !== undefined
        ? draft.service.fields.findIndex((field) => field.key === key)
        : /^imeis?(\.|$)/.test(first.field)
          ? draft.service.fields.findIndex((field) => field.isMainInput)
          : -1;
    if (index < 0) return false;
    const { quote: _stale, ...rest } = draft;
    const next: OrderDraft = { ...rest, step: { type: 'field', index, page: 0 } };
    this.drafts.set(turn.userId, next);
    await this.show(turn, fieldScreen(next, first.message), { fresh: true });
    return true;
  }

  private async onDraftText(turn: Turn, draft: OrderDraft, text: string): Promise<void> {
    if (text.length > MAX_ANSWER_LENGTH) return this.show(turn, noteScreen('That is too long for this field.', false));
    const { step, service } = draft;
    if (step.type === 'confirm') {
      return this.show(
        turn,
        noteScreen('Press Confirm or Cancel under the order summary. To leave the order, send /cancel.', false),
      );
    }
    if (step.type === 'quantity') {
      const quantity = /^\d{1,6}$/.test(text) ? Number(text) : Number.NaN;
      if (!Number.isInteger(quantity) || quantity < service.minQty || quantity > service.maxQty) {
        return this.show(turn, quantityScreen(draft, `Send a number from ${service.minQty} to ${service.maxQty}.`));
      }
      return this.summarize(turn, { ...draft, quantity });
    }
    const field = service.fields[step.index];
    if (field === undefined) return this.abandon(turn);

    if (field.fieldType === 'select') {
      const matches = matchingOptions(field.options, text);
      const exact = checkAnswer(field, text, false);
      const chosen = exact.ok ? exact.value : matches.length === 1 ? matches[0]!.label : undefined;
      if (chosen === undefined) {
        // What was typed narrows the list; nothing matching shows the whole list again with a note.
        const next: OrderDraft =
          matches.length === 0
            ? { ...draft, step: { type: 'field', index: step.index, page: 0 } }
            : { ...draft, step: { type: 'field', index: step.index, page: 0, filter: text.slice(0, 60) } };
        this.drafts.set(turn.userId, next);
        return this.show(
          turn,
          fieldScreen(next, matches.length === 0 ? 'No option matches that. Choose one from the list.' : undefined),
        );
      }
      return this.advance(turn, { ...draft, answers: { ...draft.answers, [field.key]: chosen } }, step.index + 1);
    }

    const checked = checkAnswer(field, text, service.bulkImeis);
    if (!checked.ok) return this.show(turn, fieldScreen(draft, checked.message));
    const { imeis: _dropped, ...withoutList } = draft;
    const next: OrderDraft = {
      ...(field.isMainInput ? withoutList : draft),
      answers: { ...draft.answers, [field.key]: checked.value },
      ...('imeis' in checked ? { imeis: checked.imeis } : {}),
    };
    return this.advance(turn, next, step.index + 1);
  }

  private async onDraftAction(
    turn: Turn,
    draft: OrderDraft,
    action: Extract<Action, { readonly draft: string }>,
    answer: (text?: string) => Promise<void>,
  ): Promise<void> {
    const { step, service } = draft;
    switch (action.kind) {
      case 'option':
      case 'optionPage':
      case 'skip': {
        if (step.type !== 'field' || step.index !== action.field) return answer(TEXT.staleButton);
        const field = service.fields[step.index];
        if (field === undefined) return answer(TEXT.staleButton);
        if (action.kind === 'skip') {
          if (field.required) return answer(TEXT.staleButton);
          const { [field.key]: _removed, ...answers } = draft.answers;
          return this.advance(turn, { ...draft, answers }, step.index + 1);
        }
        if (field.fieldType !== 'select') return answer(TEXT.staleButton);
        if (action.kind === 'optionPage') {
          const next: OrderDraft = { ...draft, step: { ...step, page: action.page } };
          this.drafts.set(turn.userId, next);
          return this.show(turn, fieldScreen(next));
        }
        const option = field.options[action.option];
        if (option === undefined) return answer(TEXT.staleButton);
        return this.advance(turn, { ...draft, answers: { ...draft.answers, [field.key]: option } }, step.index + 1);
      }
      case 'quantity': {
        if (step.type !== 'quantity') return answer(TEXT.staleButton);
        if (action.quantity < service.minQty || action.quantity > service.maxQty) return answer(TEXT.staleButton);
        return this.summarize(turn, { ...draft, quantity: action.quantity });
      }
      case 'confirm': {
        // Only the Confirm of the summary on screen now: an older summary of this draft (a price change posts a new one) is stale.
        if (step.type !== 'confirm' || action.nonce !== step.nonce) return answer(TEXT.staleButton);
        return this.place(turn, draft, step.nonce, answer);
      }
    }
  }

  /** Places the order of a summary the person confirmed. */
  private async place(
    turn: Turn,
    draft: OrderDraft,
    nonce: string,
    answer: (text?: string) => Promise<void>,
  ): Promise<void> {
    const { backend } = this.deps;
    if (!this.orderLimit.take(String(turn.userId)).allowed) return answer(TEXT.tooManyOrders);
    // Answered now: the placement can take seconds, and a press must not look ignored.
    await answer();

    const quote = draft.quote;
    // Confirm exists only under a summary, and a summary always holds its quote.
    if (quote === undefined) return;
    if (!covered(quote)) {
      return this.show(turn, insufficientScreen(quote.available, quote.total, quote.currency, this.walletUrl), {
        fresh: true,
      });
    }

    let orders;
    try {
      orders = await backend.placeOrder(
        turn.userId,
        {
          ...orderInput(draft),
          ...(quote.quoteId !== null ? { quoteId: quote.quoteId } : {}),
          // The summary wrote out what Confirm accepts; the backend records it as the buyer's acceptance.
          ...(quote.consent !== null ? { consent: true as const } : {}),
        },
        // The key names this person and this one summary. The same press again, a retry after a lost answer and a
        // redelivered update all send the same key, and the backend answers them with the first result.
        `tg-${turn.userId}-${nonce}`,
      );
    } catch (error) {
      if (!(error instanceof BackendError)) throw error;
      return this.placementRefused(turn, draft, error);
    }
    this.drafts.clear(turn.userId);
    this.logger.info('An order was placed from the chat.', {
      user: turn.tag,
      orders: orders.length,
      service: draft.service.id,
    });
    // A new message, so the summary the person confirmed stays in the chat above it.
    await this.show(turn, placedScreen(orders), { fresh: true });
  }

  private async placementRefused(turn: Turn, draft: OrderDraft, error: BackendError): Promise<void> {
    const { backend } = this.deps;
    // No answer, or an answer nobody could read: the order may exist. The draft and its key stay, so "Try again" is safe.
    if (error.uncertain) return this.show(turn, uncertainScreen(draft), { fresh: true });
    switch (error.code) {
      case 'NOT_LINKED':
      case 'ACCOUNT_SUSPENDED':
        throw error;
      case 'IDEMPOTENCY_IN_PROGRESS':
        return this.show(turn, noteScreen(TEXT.working, false), { fresh: true });
      case 'INSUFFICIENT_FUNDS': {
        this.drafts.clear(turn.userId);
        const account = await backend.account(turn.userId);
        const total = draft.quote?.total ?? draft.service.price;
        return this.show(
          turn,
          insufficientScreen(
            account.wallet.available,
            total,
            draft.quote?.currency ?? account.currency,
            this.walletUrl,
          ),
          { fresh: true },
        );
      }
      case 'INVALID_TRANSITION':
      case 'QUOTE_EXPIRED': {
        // The prepared checkout ran out or was used up: nothing was charged, and a fresh summary gets a fresh one.
        const { messageId: _pressed, ...fresh } = turn;
        return this.summarize(fresh, draft, 'This summary expired. Check the fresh one and confirm again.');
      }
      case 'PRICE_CHANGED': {
        // Reading the service again is what tells the backend that the person has now seen the new price.
        const service = await backend.service(turn.userId, draft.service.id);
        const note = `The price of this service changed from ${formatMoney(draft.service.price, draft.service.currency)} to ${formatMoney(service.price, service.currency)}. Check the total and confirm again.`;
        // A new message: the summary with the old price stays above it.
        const { messageId: _pressed, ...fresh } = turn;
        return this.summarize(fresh, { ...draft, service: { ...draft.service, price: service.price } }, note);
      }
      case 'VALIDATION_FAILED':
      case 'INVALID_IMEI': {
        if (await this.backToField(turn, draft, error)) return;
        this.drafts.clear(turn.userId);
        return this.show(turn, noteScreen(`The order was not placed: ${error.message}`), { fresh: true });
      }
      default:
        // Every other refusal is final for this form (the service was switched off, the wallet is frozen…): the backend's
        // sentence says why, and nothing was charged.
        this.drafts.clear(turn.userId);
        this.logger.warn('An order from the chat was refused.', { user: turn.tag, code: error.code });
        return this.show(turn, noteScreen(`The order was not placed: ${error.message}`), { fresh: true });
    }
  }
}

/** The answers of a draft, as the backend takes them for a quote and for the order. */
function orderInput(draft: OrderDraft): OrderInput {
  const main = draft.service.fields.find((field) => field.isMainInput);
  const inputs: Record<string, string> = { ...draft.answers };
  // A list of IMEIs travels as the list alone; the single value of the main field would name one of them twice.
  if (draft.imeis !== undefined && main !== undefined) delete inputs[main.key];
  return {
    serviceId: draft.service.id,
    inputs,
    ...(needsQuantity(draft.service) && draft.imeis === undefined ? { quantity: draft.quantity } : {}),
    ...(draft.imeis !== undefined ? { imeis: draft.imeis } : {}),
  };
}

/** Whether the person is asked how many. */
function needsQuantity(service: ServiceDetail): boolean {
  return service.maxQty > service.minQty;
}

/** The quantity a draft starts with. */
function defaultQuantity(service: ServiceDetail): number {
  return service.minQty;
}
