// The Bot API client: plain HTTPS calls, no SDK. The bot token is part of the URL path, so this file is the only one that
// builds that URL (calls and file downloads), and nothing it throws or logs ever holds the URL or the token.
import { z } from 'zod';
import type { Logger } from '../log';
import { redactText } from '../log';
import { Pacer } from '../limits';
import type { BotCommand, InlineKeyboard, TelegramUpdate } from './types';
import { ALLOWED_UPDATES, updateSchema } from './types';

/** A refusal or a failure of a Bot API call. */
export class TelegramError extends Error {
  override readonly name = 'TelegramError';

  constructor(
    /** The API method that failed. */
    readonly method: string,
    /** The HTTP-like error code of Telegram; 0 when Telegram was not reached. */
    readonly code: number,
    description: string,
    /** Seconds Telegram asked to wait (a 429). */
    readonly retryAfterSeconds?: number,
  ) {
    super(`${method}: ${description}`);
  }

  /** The person blocked the bot or deleted their account: no message will reach this chat. */
  get unreachableChat(): boolean {
    return this.code === 403 || (this.code === 400 && /chat not found/i.test(this.message));
  }

  /** Trying again later may work (Telegram was not reached, asked to slow down, or failed on its side). */
  get retryable(): boolean {
    return this.code === 0 || this.code === 429 || this.code >= 500;
  }
}

const envelopeSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  description: z.string().optional(),
  error_code: z.number().int().optional(),
  parameters: z.object({ retry_after: z.number().optional() }).optional(),
});

/** What sending a text takes besides the chat and the text. */
export interface SendOptions {
  readonly keyboard?: InlineKeyboard;
  /** Stops forwarding and saving of the message in the Telegram apps. */
  readonly protect?: boolean;
  /** Delivers without a sound. */
  readonly silent?: boolean;
}

/** The construction options of {@link TelegramApi}. */
export interface TelegramApiOptions {
  readonly token: string;
  readonly logger: Logger;
  /** The HTTP function; tests pass a fake. */
  readonly fetch?: typeof fetch;
  /** The API origin; only tests and a self-hosted Bot API server change it. */
  readonly baseUrl?: string;
  /** The timeout of an ordinary call, in milliseconds. */
  readonly timeoutMs?: number;
  /** Messages a second the bot allows itself in all (Telegram's limit is about 30). */
  readonly sendsPerSecond?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
/** The longest wait this client accepts from a 429 before it gives the error to the caller. */
const MAX_RETRY_AFTER_SECONDS = 5;

/**
 * Calls the Telegram Bot API.
 *
 * Why: every bot of the project talks to Telegram through this class, so the rules are in one place: an explicit timeout on
 * every call, HTML parse mode with link previews off, one paced queue for sends, one retry after a short 429, and errors that
 * never hold the token.
 */
export class TelegramApi {
  private readonly fetchFn: typeof fetch;
  private readonly base: string;
  /** Where files are downloaded from. Like `base` it holds the token: nothing built from it is ever logged or thrown. */
  private readonly fileBase: string;
  private readonly timeoutMs: number;
  private readonly pacer: Pacer;
  private readonly logger: Logger;

  constructor(options: TelegramApiOptions) {
    if (!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(options.token)) {
      // The message names the shape, never the value.
      throw new Error('The bot token does not look like a Telegram bot token.');
    }
    this.fetchFn = options.fetch ?? fetch;
    this.base = `${options.baseUrl ?? 'https://api.telegram.org'}/bot${options.token}/`;
    this.fileBase = `${options.baseUrl ?? 'https://api.telegram.org'}/file/bot${options.token}/`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.pacer = new Pacer(options.sendsPerSecond ?? 25);
    this.logger = options.logger.child('telegram');
  }

  /**
   * Calls one method.
   *
   * @param method the Bot API method name
   * @param params its parameters (sent as JSON)
   * @param options a longer timeout (long polling) or a signal that cancels the call
   * @returns the `result` of the answer, unparsed
   * @throws {TelegramError} when Telegram refused or could not be reached
   */
  async call(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    let response: Response;
    try {
      response = await this.fetchFn(`${this.base}${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal,
        redirect: 'error',
      });
    } catch (error) {
      // The error of fetch may carry the URL: only its name is kept.
      const kind = error instanceof Error ? error.name : 'network';
      throw new TelegramError(method, 0, `Telegram could not be reached (${kind}).`);
    }
    let body: z.infer<typeof envelopeSchema>;
    try {
      body = envelopeSchema.parse(await response.json());
    } catch {
      throw new TelegramError(
        method,
        response.status >= 400 ? response.status : 0,
        'Telegram sent an answer that could not be read.',
      );
    }
    if (body.ok) return body.result;
    const retryAfter = body.parameters?.retry_after;
    throw new TelegramError(
      method,
      body.error_code ?? response.status,
      redactText(body.description ?? `HTTP ${response.status}`),
      typeof retryAfter === 'number' && retryAfter > 0 ? Math.ceil(retryAfter) : undefined,
    );
  }

  /** Reads the bot's own account; used at start to check the token and learn the username. */
  async getMe(): Promise<{ readonly id: number; readonly username: string }> {
    const result = await this.call('getMe', {});
    return z.object({ id: z.number().int(), username: z.string().min(1) }).parse(result);
  }

  /**
   * Waits for updates (long polling).
   *
   * @param offset the first update id wanted (one more than the last one handled), which also confirms the earlier ones
   * @param timeoutSeconds how long Telegram may hold the call open
   * @param signal cancels the wait at shutdown
   * @returns the updates that could be read; an update that does not fit the schema is returned as its id only, so the
   *   caller still moves past it
   */
  async getUpdates(
    offset: number | undefined,
    timeoutSeconds: number,
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<{ readonly updateId: number; readonly update?: TelegramUpdate }>> {
    const result = await this.call(
      'getUpdates',
      {
        ...(offset === undefined ? {} : { offset }),
        timeout: timeoutSeconds,
        limit: 100,
        allowed_updates: ALLOWED_UPDATES,
      },
      { timeoutMs: (timeoutSeconds + 10) * 1000, ...(signal ? { signal } : {}) },
    );
    const raw = z.array(z.unknown()).parse(result);
    const out: Array<{ updateId: number; update?: TelegramUpdate }> = [];
    for (const item of raw) {
      const id = z.object({ update_id: z.number().int() }).safeParse(item);
      if (!id.success) continue;
      const parsed = updateSchema.safeParse(item);
      out.push(parsed.success ? { updateId: id.data.update_id, update: parsed.data } : { updateId: id.data.update_id });
    }
    return out;
  }

  /**
   * Sends an HTML message to a chat.
   *
   * @param chatId the chat
   * @param html the text in Telegram's HTML, already escaped (see `html.ts`), at most 4096 characters after parsing
   * @param options buttons, protection and silence
   * @returns the id of the message sent
   * @throws {TelegramError} when Telegram refused it
   */
  async sendMessage(chatId: number, html: string, options: SendOptions = {}): Promise<number> {
    const result = await this.paced('sendMessage', {
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(options.keyboard ? { reply_markup: { inline_keyboard: options.keyboard } } : {}),
      ...(options.protect ? { protect_content: true } : {}),
      ...(options.silent ? { disable_notification: true } : {}),
    });
    return z.object({ message_id: z.number().int() }).parse(result).message_id;
  }

  /**
   * Replaces the text and buttons of a message the bot sent.
   *
   * @param chatId the chat
   * @param messageId the message
   * @param html the new text
   * @param keyboard the new buttons; none removes them
   * @throws {TelegramError} when Telegram refused it; "message is not modified" is not an error and resolves
   */
  async editMessageText(chatId: number, messageId: number, html: string, keyboard?: InlineKeyboard): Promise<void> {
    try {
      await this.paced('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: keyboard ?? [] },
      });
    } catch (error) {
      if (error instanceof TelegramError && error.code === 400 && /not modified/i.test(error.message)) return;
      throw error;
    }
  }

  /**
   * Answers a button press, which ends the progress mark on the button.
   *
   * @param callbackQueryId the id of the press
   * @param text a short note shown to the person (at most 200 characters); none shows nothing
   * @param alert shows the note as a dialog instead of a toast
   */
  async answerCallbackQuery(callbackQueryId: string, text?: string, alert = false): Promise<void> {
    try {
      await this.call('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        ...(text === undefined ? {} : { text: text.slice(0, 200), show_alert: alert }),
      });
    } catch (error) {
      // A press that is too old to answer is not worth failing the handler for.
      this.logger.debug('A button press could not be answered.', { error });
    }
  }

  /**
   * Shows "typing…" (or another activity) in a chat for a few seconds, while a slow answer is prepared.
   *
   * @param chatId the chat
   * @param action the activity Telegram shows
   */
  async sendChatAction(chatId: number, action: 'typing' = 'typing'): Promise<void> {
    try {
      await this.call('sendChatAction', { chat_id: chatId, action });
    } catch (error) {
      // Only a courtesy: the answer itself follows.
      this.logger.debug('A chat action could not be sent.', { error });
    }
  }

  /**
   * Downloads a file a person sent to the bot, into memory, never more than a given size.
   *
   * Why: a file is input from outside. Its size is not taken from Telegram's word or from a header: the bytes are counted while they
   * arrive and the download stops at the limit. The file is never written to disk. The address it is fetched from holds the bot
   * token, so no error of this method carries the address or the error of `fetch`.
   *
   * @param fileId the `file_id` of the file
   * @param maxBytes the most bytes accepted
   * @returns the bytes
   * @throws {TelegramError} `413` when the file is larger than `maxBytes`; `400` for a file path that is not a plain path; otherwise
   *   what Telegram answered, or code 0 when it was not reached
   */
  async downloadFile(fileId: string, maxBytes: number): Promise<Uint8Array> {
    const method = 'downloadFile';
    const answer = z
      .object({ file_path: z.string().min(1).max(512).optional(), file_size: z.number().int().min(0).optional() })
      .safeParse(await this.call('getFile', { file_id: fileId }));
    if (!answer.success) throw new TelegramError(method, 0, 'Telegram described the file in an unexpected shape.');
    const file = answer.data;
    if (file.file_size !== undefined && file.file_size > maxBytes) {
      throw new TelegramError(method, 413, 'The file is larger than allowed.');
    }
    // Telegram's paths are `voice/file_12.oga`; anything else is not joined to the address.
    if (
      file.file_path === undefined ||
      !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(file.file_path) ||
      file.file_path.includes('..')
    ) {
      throw new TelegramError(method, 400, 'Telegram gave no usable file path.');
    }
    let response: Response;
    try {
      response = await this.fetchFn(`${this.fileBase}${file.file_path}`, {
        method: 'GET',
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (error) {
      const kind = error instanceof Error ? error.name : 'network';
      throw new TelegramError(method, 0, `Telegram could not be reached (${kind}).`);
    }
    if (!response.ok || response.body === null) {
      await response.body?.cancel().catch(() => undefined);
      throw new TelegramError(
        method,
        response.status >= 400 ? response.status : 0,
        'The file could not be downloaded.',
      );
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new TelegramError(method, 413, 'The file is larger than allowed.');
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      const kind = error instanceof Error ? error.name : 'network';
      throw new TelegramError(method, 0, `The download stopped (${kind}).`);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  /**
   * Sets the command menu of private chats.
   *
   * @param commands the menu, at most 100 entries
   */
  async setMyCommands(commands: ReadonlyArray<BotCommand>): Promise<void> {
    await this.call('setMyCommands', { commands, scope: { type: 'all_private_chats' } });
  }

  /**
   * Registers the webhook.
   *
   * @param url the public HTTPS address Telegram posts updates to
   * @param secretToken 1 to 256 characters of `A-Z a-z 0-9 _ -`; Telegram sends it back in `X-Telegram-Bot-Api-Secret-Token`
   */
  async setWebhook(url: string, secretToken: string): Promise<void> {
    await this.call('setWebhook', {
      url,
      secret_token: secretToken,
      allowed_updates: ALLOWED_UPDATES,
      max_connections: 20,
    });
  }

  /** Removes the webhook, so long polling can be used; pending updates are kept. */
  async deleteWebhook(): Promise<void> {
    await this.call('deleteWebhook', { drop_pending_updates: false });
  }

  /** A send: paced, and tried once more after a short "slow down" of Telegram. */
  private async paced(method: string, params: Readonly<Record<string, unknown>>): Promise<unknown> {
    await this.pacer.turn();
    try {
      return await this.call(method, params);
    } catch (error) {
      if (
        error instanceof TelegramError &&
        error.code === 429 &&
        error.retryAfterSeconds !== undefined &&
        error.retryAfterSeconds <= MAX_RETRY_AFTER_SECONDS
      ) {
        this.logger.warn('Telegram asked to slow down; waiting once.', { method, seconds: error.retryAfterSeconds });
        await new Promise((resolve) => setTimeout(resolve, error.retryAfterSeconds! * 1000));
        await this.pacer.turn();
        return this.call(method, params);
      }
      throw error;
    }
  }
}
