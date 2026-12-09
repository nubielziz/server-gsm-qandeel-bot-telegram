// The bot's only door to the backend: the routes under `/bot/v1`, each request signed with the service key (signing.ts).
// The bot holds no password, no session and no database of its own: who a Telegram user is, what they may see and what an
// order costs are all decided by the backend on every call.
import type { Logger } from '@gsm-bots/shared';
import { z } from 'zod';
import {
  type Account,
  type Category,
  type Notice,
  type OrderDetail,
  type OrderRow,
  type Problem,
  type Quote,
  type ServiceDetail,
  type ServiceNamesPage,
  type ServiceRow,
  accountSchema,
  categorySchema,
  linkClaimSchema,
  noticeFeedSchema,
  orderDetailSchema,
  orderRowSchema,
  placedSchema,
  problemSchema,
  quoteSchema,
  serviceDetailSchema,
  serviceNamesSchema,
  serviceRowSchema,
} from './schemas';
import { SIGNATURE_HEADER, newNonce, signatureHeader } from './signing';

/**
 * A refusal of the backend, or a failure to reach it.
 *
 * `code` is the backend's error code (`NOT_LINKED`, `INSUFFICIENT_FUNDS`, `VALIDATION_FAILED`…), or one of two of this client:
 * `UNREACHABLE` (no answer: for a write, nobody knows whether it happened) and `BAD_ANSWER` (an answer that could not be read).
 */
export class BackendError extends Error {
  override readonly name = 'BackendError';

  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
    readonly problem?: Problem,
  ) {
    super(detail);
  }

  /** True when the request may or may not have been carried out. */
  get uncertain(): boolean {
    return this.code === 'UNREACHABLE' || this.code === 'BAD_ANSWER' || this.status >= 500;
  }
}

/** A page of a list: the rows and how many rows there are in all. */
export interface Page<T> {
  readonly rows: readonly T[];
  readonly total: number;
}

/** What placing an order takes. */
export interface OrderInput {
  readonly serviceId: number;
  /** The answers of the order form, by field key. */
  readonly inputs: Readonly<Record<string, string>>;
  readonly quantity?: number;
  /** Several IMEIs: one order each, all or none. */
  readonly imeis?: readonly string[];
}

/** What placing adds to the answers: the quote the person confirmed, and that they accepted what it listed. */
export interface PlaceOrderInput extends OrderInput {
  /** The prepared checkout of the quote, when the quote had one. */
  readonly quoteId?: string;
  /** True when the summary listed things to accept and the person pressed Confirm under them. */
  readonly consent?: true;
}

/** The construction options of {@link BackendClient}. */
export interface BackendClientOptions {
  readonly origin: string;
  readonly keyId: string;
  readonly key: string;
  readonly timeoutMs: number;
  readonly logger: Logger;
  readonly fetch?: typeof fetch;
  /** The clock, in milliseconds; tests pass their own. */
  readonly now?: () => number;
}

interface Call {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
  readonly idempotencyKey?: string;
}

/**
 * Calls the bot routes of the backend.
 *
 * Why: one class signs, times out, parses and names the errors of every call, so no handler of the bot builds a URL or reads
 * an unchecked answer. A Telegram user id is the only identity a call carries; the backend maps it to the connected account
 * and answers `NOT_LINKED` (404) when there is none.
 */
export class BackendClient {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly logger: Logger;

  constructor(private readonly options: BackendClientOptions) {
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.logger = options.logger.child('backend');
  }

  /**
   * Connects a Telegram user to the account a connect code was made for.
   *
   * @throws {BackendError} `TOKEN_INVALID` (410) for a code that is unknown, used or older than its ten minutes
   */
  async claimLink(input: {
    readonly token: string;
    readonly telegramUserId: number;
    readonly chatId: number;
    readonly username?: string;
    readonly firstName?: string;
    /** Move a chat that is connected to another account (the person confirmed it). */
    readonly replace?: boolean;
  }): Promise<z.infer<typeof linkClaimSchema>> {
    return read(linkClaimSchema, await this.json({ method: 'POST', path: '/bot/v1/links', body: input }));
  }

  /** Disconnects a Telegram user from its account. Resolves also when there was no connection. */
  async unlink(telegramUserId: number): Promise<void> {
    await this.json({ method: 'DELETE', path: `${user(telegramUserId)}/link` });
  }

  /** Tells the backend whether messages reach this user (false after they blocked the bot). */
  async setReachable(telegramUserId: number, reachable: boolean): Promise<void> {
    await this.json({ method: 'PUT', path: `${user(telegramUserId)}/reachable`, body: { reachable } });
  }

  /**
   * Reads the connected account and its wallet.
   *
   * @throws {BackendError} `NOT_LINKED` (404), `ACCOUNT_SUSPENDED` (403)
   */
  async account(telegramUserId: number): Promise<Account> {
    return read(accountSchema, await this.json({ method: 'GET', path: `${user(telegramUserId)}/account` }));
  }

  /** Lists the groups of services this account can see. */
  async categories(telegramUserId: number): Promise<readonly Category[]> {
    return read(
      z.array(categorySchema).max(2000),
      await this.json({ method: 'GET', path: `${user(telegramUserId)}/categories` }),
    );
  }

  /** Lists services at this account's prices, by group or by words. */
  async services(
    telegramUserId: number,
    filter: { readonly categoryId?: number; readonly q?: string; readonly start: number; readonly end: number },
  ): Promise<Page<ServiceRow>> {
    return this.page(
      {
        method: 'GET',
        path: `${user(telegramUserId)}/services`,
        query: { categoryId: filter.categoryId, q: filter.q, _start: filter.start, _end: filter.end },
      },
      serviceRowSchema,
    );
  }

  /**
   * Searches the services by words and, when the bot has them, by candidates of its meaning index.
   *
   * @param telegramUserId the person
   * @param search `q`: the typed words, or the transcript of a voice note; `spoken`: true for a transcript, so the backend
   *   keeps the words worth searching for; `phrases`: search phrases in the words of the trade (at most three, already held
   *   to the shape of search words), searched before the words of `q`; `ids`: service ids nearest in meaning, best first
   *   (at most 60), which the backend answers only when this account may order them; `limit`: the most rows wanted (1 to 40;
   *   ten without it)
   * @returns the services found at this account's prices, best first; none when nothing matched
   */
  async searchServices(
    telegramUserId: number,
    search: {
      readonly q: string;
      readonly spoken: boolean;
      readonly phrases?: readonly string[];
      readonly ids?: readonly number[];
      readonly limit?: number;
    },
  ): Promise<readonly ServiceRow[]> {
    return read(
      z.array(serviceRowSchema).max(50),
      await this.json({
        method: 'GET',
        path: `${user(telegramUserId)}/services/search`,
        query: {
          q: search.q,
          ...(search.spoken ? { spoken: 'true' } : {}),
          // A phrase never holds `|` (`cleanPhrases`), so it can join them.
          ...(search.phrases && search.phrases.length > 0 ? { phrases: search.phrases.join('|') } : {}),
          ...(search.ids && search.ids.length > 0 ? { ids: search.ids.join(',') } : {}),
          ...(search.limit === undefined ? {} : { limit: String(search.limit) }),
        },
      }),
    );
  }

  /**
   * Reads one page of the names of the services on offer, for the meaning index: names and ids, no price and no account.
   *
   * @param after the last id of the page before; 0 for the first page
   * @returns the services of the page in id order, and `next`: the id to go on from, or `null` on the last page
   */
  async serviceNames(after: number): Promise<ServiceNamesPage> {
    return read(
      serviceNamesSchema,
      await this.json({ method: 'GET', path: '/bot/v1/services/names', query: { after: String(after), limit: '500' } }),
    );
  }

  /** Reads one service with its order form. */
  async service(telegramUserId: number, serviceId: number): Promise<ServiceDetail> {
    return read(
      serviceDetailSchema,
      await this.json({ method: 'GET', path: `${user(telegramUserId)}/services/${serviceId}` }),
    );
  }

  /** Lists this account's orders, newest first; `q` finds by IMEI, input or order number. */
  async orders(
    telegramUserId: number,
    filter: { readonly q?: string; readonly start: number; readonly end: number },
  ): Promise<Page<OrderRow>> {
    return this.page(
      {
        method: 'GET',
        path: `${user(telegramUserId)}/orders`,
        query: { q: filter.q, _start: filter.start, _end: filter.end },
      },
      orderRowSchema,
    );
  }

  /** Reads one of this account's orders with its result. */
  async order(telegramUserId: number, orderId: number): Promise<OrderDetail> {
    return read(
      orderDetailSchema,
      await this.json({ method: 'GET', path: `${user(telegramUserId)}/orders/${orderId}` }),
    );
  }

  /**
   * Asks what an order would cost now. Nothing is placed or charged.
   *
   * @throws {BackendError} `VALIDATION_FAILED` / `INVALID_IMEI` (422) with the field that is wrong, `SERVICE_DISABLED`…
   */
  async quote(telegramUserId: number, input: OrderInput): Promise<Quote> {
    return read(
      quoteSchema,
      await this.json({ method: 'POST', path: `${user(telegramUserId)}/orders/quote`, body: input }),
    );
  }

  /**
   * Places an order from the account's balance.
   *
   * @param idempotencyKey one key per confirmation: sending the same key again returns the first answer and places nothing
   * @throws {BackendError} `INSUFFICIENT_FUNDS` (402), `PRICE_CHANGED` (409), `VALIDATION_FAILED` (422), `SERVICE_DISABLED` (409)…;
   *   when `uncertain` is true the caller must not make a new key
   */
  async placeOrder(
    telegramUserId: number,
    input: PlaceOrderInput,
    idempotencyKey: string,
  ): Promise<readonly OrderRow[]> {
    const answer = await this.json({
      method: 'POST',
      path: `${user(telegramUserId)}/orders`,
      body: input,
      idempotencyKey,
    });
    return read(placedSchema, answer).orders;
  }

  /** Cancels an order that has not been sent yet. */
  async cancelOrder(telegramUserId: number, orderId: number): Promise<void> {
    await this.json({ method: 'POST', path: `${user(telegramUserId)}/orders/${orderId}/cancel`, body: {} });
  }

  /** Reads the notices that wait to be sent to chats. */
  async notices(limit: number): Promise<readonly Notice[]> {
    return read(noticeFeedSchema, await this.json({ method: 'GET', path: '/bot/v1/notices', query: { limit } }))
      .notices;
  }

  /**
   * Reports how far each stream of the feed has been dealt with: sent, or given up for good. The backend never moves a stream
   * back and never past what it offered.
   *
   * @param positions the last position dealt with, per stream; a stream left out is not moved
   */
  async ackNotices(positions: { readonly orders?: number; readonly inbox?: number }): Promise<void> {
    await this.json({ method: 'POST', path: '/bot/v1/notices/ack', body: positions });
  }

  private async page<S extends z.ZodType>(call: Call, row: S): Promise<Page<z.infer<S>>> {
    const { data, total } = await this.send(call);
    const rows = read(z.array(row).max(200), data);
    return { rows, total: total ?? rows.length };
  }

  private async json(call: Call): Promise<unknown> {
    return (await this.send(call)).data;
  }

  private async send(call: Call): Promise<{ readonly data: unknown; readonly total?: number }> {
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(call.query ?? {})) {
      if (value !== undefined && value !== '') search.set(name, String(value));
    }
    const query = search.toString();
    const pathAndQuery = query === '' ? call.path : `${call.path}?${query}`;
    const body = call.body === undefined ? '' : JSON.stringify(call.body);
    const headers: Record<string, string> = {
      accept: 'application/json',
      [SIGNATURE_HEADER]: signatureHeader(this.options.keyId, this.options.key, {
        method: call.method,
        pathAndQuery,
        body,
        timestamp: Math.floor(this.now() / 1000),
        nonce: newNonce(),
      }),
    };
    if (call.body !== undefined) headers['content-type'] = 'application/json';
    if (call.idempotencyKey !== undefined) headers['idempotency-key'] = call.idempotencyKey;

    let response: Response;
    try {
      response = await this.fetchFn(`${this.options.origin}${pathAndQuery}`, {
        method: call.method,
        headers,
        ...(call.body === undefined ? {} : { body }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
        // The backend never redirects these routes; following one could carry the signed request somewhere else.
        redirect: 'error',
      });
    } catch (error) {
      this.logger.warn('The backend could not be reached.', { method: call.method, route: routeOf(call.path), error });
      throw new BackendError(0, 'UNREACHABLE', 'The backend could not be reached.');
    }

    if (response.status === 204) return { data: undefined };
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new BackendError(response.status, 'BAD_ANSWER', 'The backend sent an answer that could not be read.');
    }
    if (response.ok) {
      const total = Number(response.headers.get('x-total-count') ?? Number.NaN);
      return Number.isInteger(total) && total >= 0 ? { data, total } : { data };
    }
    const problem = problemSchema.safeParse(data);
    if (!problem.success) {
      throw new BackendError(response.status, 'BAD_ANSWER', 'The backend sent an error that could not be read.');
    }
    if (response.status >= 500 || response.status === 401) {
      // 401 here means the service key or the clock is wrong: a fault of the installation, never of the person in the chat.
      this.logger.error('The backend refused or failed a bot request.', {
        method: call.method,
        route: routeOf(call.path),
        status: response.status,
        code: problem.data.code,
      });
    }
    throw new BackendError(response.status, problem.data.code, problem.data.detail ?? problem.data.code, problem.data);
  }
}

/**
 * Checks an answer against its schema.
 *
 * @throws {BackendError} `BAD_ANSWER` when the answer does not fit: the request itself may have been carried out
 */
function read<S extends z.ZodType>(schema: S, data: unknown): z.infer<S> {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new BackendError(200, 'BAD_ANSWER', 'The backend sent an answer of an unexpected shape.');
  return parsed.data;
}

/** The path prefix of the routes that act for one Telegram user. */
function user(telegramUserId: number): string {
  if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) throw new RangeError('Not a Telegram user id.');
  return `/bot/v1/users/${telegramUserId}`;
}

/** A path with its numbers replaced, for logs: no Telegram id and no order id is written. */
function routeOf(path: string): string {
  return path.replace(/\d+/g, ':id');
}
