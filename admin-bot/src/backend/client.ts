// The bot's only door to the backend: the two routes of the staff notice feed under `/bot/admin/v1`, each request signed
// with the bot's own service key. The bot reads notices and reports how far it got; it asks for nothing else and changes
// nothing in the shop.
import { type Logger, SIGNATURE_HEADER, newNonce, signatureHeader } from '@gsm-bots/shared';
import {
  type FeedItem,
  type Problem,
  noticeFeedSchema,
  noticePlaceSchema,
  noticeSchema,
  problemSchema,
} from './schemas';

/**
 * A refusal of the backend, or a failure to reach it.
 *
 * `code` is the backend's error code (`UNAUTHORIZED`, `RATE_LIMITED`, `VALIDATION_FAILED`…), or one of two of this client:
 * `UNREACHABLE` (no answer) and `BAD_ANSWER` (an answer that could not be read).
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
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
}

const NOTICES = '/bot/admin/v1/notices';
const ACK = '/bot/admin/v1/notices/ack';

/**
 * Calls the staff notice routes of the backend.
 *
 * Why: one class signs, times out, parses and names the errors of both calls, so nothing else in the bot builds a URL or
 * reads an unchecked answer. The requests carry no identity besides the bot's own signature: who receives a notice is the
 * bot's configuration, and what a notice says is the backend's.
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
   * Reads the notices that wait to be sent, oldest first in each stream.
   *
   * @param limit the most notices wanted
   * @returns the entries in the order the backend sent them; a notice that does not fit the schema comes back as its place
   *   only, so the caller can move past it
   * @throws {BackendError} `UNREACHABLE`, `BAD_ANSWER` (the envelope, or the place of a notice, could not be read), or the
   *   backend's own code
   */
  async notices(limit: number): Promise<readonly FeedItem[]> {
    const data = await this.send({ method: 'GET', path: NOTICES, query: { limit } });
    const feed = noticeFeedSchema.safeParse(data);
    if (!feed.success) throw new BackendError(200, 'BAD_ANSWER', 'The backend sent a feed of an unexpected shape.');
    const items: FeedItem[] = [];
    for (const raw of feed.data.notices) {
      const notice = noticeSchema.safeParse(raw);
      if (notice.success) {
        items.push({ stream: notice.data.stream, position: notice.data.position, notice: notice.data });
        continue;
      }
      const place = noticePlaceSchema.safeParse(raw);
      // Without its place a notice cannot be passed over, and sending what follows would break the order of its stream.
      if (!place.success) throw new BackendError(200, 'BAD_ANSWER', 'The backend sent a notice without its place.');
      items.push(place.data);
    }
    return items;
  }

  /**
   * Reports how far each stream of the feed has been dealt with: delivered to every configured chat, or given up for good.
   * The backend never moves a stream back and never past what it offered.
   *
   * @param positions the last position dealt with, by stream name; a stream left out is not moved
   */
  async ackNotices(positions: Readonly<Record<string, number>>): Promise<void> {
    await this.send({ method: 'POST', path: ACK, body: { positions } });
  }

  private async send(call: Call): Promise<unknown> {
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
      this.logger.warn('The backend could not be reached.', { method: call.method, route: call.path, error });
      throw new BackendError(0, 'UNREACHABLE', 'The backend could not be reached.');
    }

    if (response.status === 204) return undefined;
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new BackendError(response.status, 'BAD_ANSWER', 'The backend sent an answer that could not be read.');
    }
    if (response.ok) return data;
    const problem = problemSchema.safeParse(data);
    if (!problem.success) {
      throw new BackendError(response.status, 'BAD_ANSWER', 'The backend sent an error that could not be read.');
    }
    if (response.status >= 500 || response.status === 401) {
      // 401 here means the service key or the clock is wrong: a fault of the installation.
      this.logger.error('The backend refused or failed a bot request.', {
        method: call.method,
        route: call.path,
        status: response.status,
        code: problem.data.code,
      });
    }
    throw new BackendError(response.status, problem.data.code, problem.data.detail ?? problem.data.code, problem.data);
  }
}
