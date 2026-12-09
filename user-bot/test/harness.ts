// A fake Telegram and a fake backend for the bot's tests. The fake backend checks every signature the way the real one must,
// so the tests also pin the signing format.
import { TelegramApi, type TelegramUpdate, createLogger } from '@gsm-bots/shared';
import { BackendClient } from '../src/backend/client';
import { SIGNATURE_HEADER, canonicalText } from '../src/backend/signing';
import { UserBot } from '../src/bot/bot';
import { ServiceFinder } from '../src/search/finder';
import { OpenRouterError } from '../src/search/openrouter';
import { TranscribeError, type TranscribeFailure, type Transcriber } from '../src/voice/transcriber';
import { oggOpus } from './ogg-fixture';

export const BOT_TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const SERVICE_KEY = 'k'.repeat(48);
export const USER = 1001;
export const LINK_TOKEN = 'L'.repeat(43);
export const IMEI = '490154203237518';
export const IMEI_2 = '356938035643809';

/** One call the bot made to Telegram. */
export interface TelegramCall {
  readonly method: string;
  readonly body: Record<string, unknown>;
}

/** A recorded request to the fake backend. */
export interface BackendCall {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly idempotencyKey: string | null;
}

const service = {
  id: 7,
  name: 'iPhone <Unlock> & Check',
  type: 'imei',
  category: { id: 3, name: 'Apple' },
  price: '10.0000',
  currency: 'USD',
  deliveryTime: '1-3 days',
  info: 'All models.',
  minQty: 1,
  maxQty: 1,
  qtyOptions: [],
  fields: [
    { key: 'imei', label: 'IMEI', fieldType: 'imei', required: true, options: [], isMainInput: true },
    {
      key: 'model',
      label: 'Model',
      fieldType: 'select',
      required: false,
      options: ['iPhone 15', 'iPhone 15 Pro', 'iPhone 16'],
      isMainInput: false,
    },
  ],
  orderable: true,
  shopPath: '/services/iphone-unlock',
  bulkImeis: true,
};

const orderRow = (id: number, input: string) => ({
  id,
  status: 'pending',
  service: { id: 7, name: service.name },
  imei: input,
  quantity: 1,
  totalPrice: '10.0000',
  currency: 'USD',
  createdAt: '2026-12-08T10:00:00.000Z',
  completedAt: null,
});

/** The world a test runs in. */
export class World {
  readonly telegram: TelegramCall[] = [];
  readonly backendCalls: BackendCall[] = [];
  readonly nonces = new Set<string>();
  linked = new Set<number>();
  available = '25.0000';
  canOrder = true;
  /** A retail rank: the shop's checkout prices the order with tax and needs the buyer's acceptance. */
  retail = false;
  /** Makes the next quote fail on the IMEI field. */
  failQuote = false;
  quotes = 0;
  expireQuote = false;
  /** Orders placed, by idempotency key. */
  readonly placed = new Map<string, ReturnType<typeof orderRow>[]>();
  nextOrderId = 500;
  /** The chat is connected to another account: a claim without `replace` is refused with ALREADY_LINKED (decision 105). */
  linkedElsewhere = false;
  /** Makes the next placement fail in a chosen way. */
  failPlacement: 'unreachable' | 'price' | 'funds' | 'validation' | undefined;
  price = service.price;
  now = Date.parse('2026-12-08T10:00:00.000Z');
  /** What the fake speech service hears in the next voice note, or the way it fails. */
  heard = 'i need to unlock an iphone';
  /** Makes the fake speech service fail in a chosen way until it is cleared. */
  speechFails: TranscribeFailure | undefined;
  /** The sizes of the recordings the speech service was given. */
  readonly transcribed: number[] = [];
  /** The true size of the next voice file on Telegram's side, whatever the message claims. */
  voiceBytes = 4000;
  /** How long the audio of the next voice file really is, whatever the message claims. */
  voiceSeconds = 4;
  /** A granule position the next voice file writes on its last page instead of the true one (a lying header). */
  voiceClaimedGranule: bigint | undefined;
  /** What the fake language model makes of the next sentence; `undefined` when it gives no answer. */
  understood: string[] | undefined = [];
  /** The sentences the language model was given. */
  readonly interpreted: string[] = [];
  /** The searches the fake backend was asked for. */
  readonly searches: Array<{
    q: string | null;
    spoken: string | null;
    phrases?: string;
    ids?: string;
    limit?: string;
  }> = [];
  /** Makes the fake backend refuse a search that carries phrases or candidates (an older release). */
  refusePhrases = false;
  /** The ids the fake meaning index gives: nearest to the sentence, and nearest to the phrases. */
  nearest: [number[], number[]] = [[], []];
  /** The texts the fake embedding model was given. */
  readonly embedded: Array<{ texts: readonly string[]; kind: string }> = [];
  /** Makes the fake embedding model, or the fake rerank model, fail. */
  embedFails = false;
  rerankFails = false;
  /** What the fake rerank model was given, and the order it answers (the order given, when absent). */
  readonly reranked: Array<{ query: string; documents: readonly string[]; top: number }> = [];
  order: number[] | undefined;
  /** How many services a search finds. */
  found = 1;
  /** Every line the bot logged, as one text: nothing a person said may be in it. */
  log = '';
  private updateId = 0;
  readonly bot: UserBot;

  constructor(
    limits: { userBurst?: number; ordersPerHour?: number; linkAttemptsPerHour?: number } = {},
    voice:
      | {
          maxSeconds?: number;
          perMinute?: number;
          perDay?: number;
          perHourAll?: number;
          onlyUserIds?: Set<number>;
          /** False: no language model reads what was heard. */
          interpreter?: boolean;
          /** True: a meaning index and an embedding model give candidates; a rerank model orders the rows. */
          meaning?: boolean;
          rerank?: boolean;
          /** True: typed searches use the same steps. */
          typed?: boolean;
          typedPerMinute?: number;
          typedPerHourAll?: number;
        }
      | false = {},
  ) {
    const logger = createLogger({
      level: 'debug',
      sink: (line) => {
        this.log += `${line}\n`;
      },
    });
    const transcriber: Transcriber = {
      transcribe: (audio) => {
        this.transcribed.push(audio.byteLength);
        if (this.speechFails !== undefined) return Promise.reject(new TranscribeError(this.speechFails, 500));
        return Promise.resolve(this.heard);
      },
    };
    const api = new TelegramApi({
      token: BOT_TOKEN,
      logger,
      sendsPerSecond: 10_000,
      fetch: ((url: string, init: RequestInit) => {
        if (url.includes('/file/bot')) {
          this.telegram.push({ method: 'download', body: { path: url.slice(url.indexOf('/voice/')) } });
          // A file far larger than any voice note is filler: only its size matters (the download is cut before the end).
          const file =
            this.voiceBytes > 40_000
              ? new Uint8Array(this.voiceBytes)
              : oggOpus(this.voiceSeconds, this.voiceBytes, this.voiceClaimedGranule);
          return Promise.resolve(new Response(file));
        }
        const method = url.slice(url.lastIndexOf('/') + 1);
        if (method === 'getFile') {
          this.telegram.push({ method, body: JSON.parse(init.body as string) as Record<string, unknown> });
          return Promise.resolve(Response.json({ ok: true, result: { file_id: 'f', file_path: 'voice/file_1.oga' } }));
        }
        this.telegram.push({ method, body: JSON.parse(init.body as string) as Record<string, unknown> });
        return Promise.resolve(
          Response.json({
            ok: true,
            result: method === 'sendMessage' ? { message_id: 900 + this.telegram.length } : true,
          }),
        );
      }) as unknown as typeof fetch,
    });
    const backend = new BackendClient({
      origin: 'http://api.internal',
      keyId: 'user-bot',
      key: SERVICE_KEY,
      timeoutMs: 1000,
      logger,
      now: () => this.now,
      fetch: ((url: string, init: RequestInit) => this.backend(url, init)) as unknown as typeof fetch,
    });
    this.bot = new UserBot({
      api,
      backend,
      logger,
      username: 'shop_bot',
      logSalt: 'salt',
      now: () => this.now,
      config: {
        shop: { origin: 'https://shop.example', connectPath: '/en/account/telegram' },
        limits: {
          userBurst: limits.userBurst ?? 100,
          userPerSecond: 1,
          ordersPerHour: limits.ordersPerHour ?? 100,
          linkAttemptsPerHour: limits.linkAttemptsPerHour ?? 5,
        },
        protectResults: false,
      },
      ...(voice === false
        ? {}
        : {
            voice: {
              transcriber,
              settings: {
                maxSeconds: voice.maxSeconds ?? 20,
                perMinute: voice.perMinute ?? 6,
                perDay: voice.perDay ?? 60,
                perHourAll: voice.perHourAll ?? 600,
                ...(voice.onlyUserIds ? { onlyUserIds: voice.onlyUserIds } : {}),
              },
            },
            finder: new ServiceFinder({
              backend,
              logger,
              now: () => this.now,
              typed: voice.typed === true,
              limits: { perMinute: voice.typedPerMinute ?? 10, perHourAll: voice.typedPerHourAll ?? 1000 },
              steps: {
                ...(voice.interpreter === false
                  ? {}
                  : {
                      interpreter: {
                        phrases: (transcript: string) => {
                          this.interpreted.push(transcript);
                          return Promise.resolve(this.understood);
                        },
                      },
                    }),
                ...(voice.meaning === true
                  ? {
                      meaning: {
                        embedder: {
                          embed: (texts: readonly string[], kind: string) => {
                            this.embedded.push({ texts, kind });
                            if (this.embedFails) return Promise.reject(new OpenRouterError(503, 'down'));
                            // The first number says which text the vector stands for.
                            return Promise.resolve(texts.map((_, at) => new Float32Array([at, 1])));
                          },
                        },
                        index: {
                          size: 5,
                          nearest: (vector: Float32Array, count: number) =>
                            (this.nearest[vector[0] === 0 ? 0 : 1] ?? []).slice(0, count),
                        },
                      },
                    }
                  : {}),
                ...(voice.rerank === true
                  ? {
                      reranker: {
                        order: (query: string, documents: readonly string[], top: number) => {
                          this.reranked.push({ query, documents, top });
                          if (this.rerankFails) return Promise.reject(new OpenRouterError(503, 'down'));
                          return Promise.resolve((this.order ?? documents.map((_, at) => at)).slice(0, top));
                        },
                      },
                    }
                  : {}),
              },
            }),
          }),
    });
  }

  /** Sends a voice note of a person in their private chat and waits until it is handled. */
  async speak(duration = 4, from = USER, extra: { file_size?: number } = {}): Promise<void> {
    this.bot.handle({
      update_id: (this.updateId += 1),
      message: {
        message_id: this.updateId,
        from: { id: from, is_bot: false, first_name: 'Sam' },
        chat: { id: from, type: 'private' },
        date: 1,
        voice: { file_id: `voice-${this.updateId}`, duration, mime_type: 'audio/ogg', ...extra },
      },
    });
    await this.bot.idle();
  }

  /** Sends a text message of a person in their private chat and waits until it is handled. */
  async say(
    text: string,
    from = USER,
    chat: { id: number; type: string } = { id: from, type: 'private' },
  ): Promise<void> {
    this.bot.handle({
      update_id: (this.updateId += 1),
      message: { message_id: this.updateId, from: { id: from, is_bot: false, first_name: 'Sam' }, chat, date: 1, text },
    } as TelegramUpdate);
    await this.bot.idle();
  }

  /** Presses a button of the last message that has it; `label` is matched as a part of the button text. */
  async press(label: string, from = USER): Promise<void> {
    const data = this.buttonData(label);
    if (data === undefined) throw new Error(`No button "${label}" on the last message.`);
    await this.pressData(data, from);
  }

  /** Presses with raw data, as anyone can send to a bot. */
  async pressData(data: string, from = USER): Promise<void> {
    this.bot.handle({
      update_id: (this.updateId += 1),
      callback_query: {
        id: `cb${this.updateId}`,
        from: { id: from, is_bot: false },
        message: { message_id: 1, chat: { id: from, type: 'private' } },
        data,
      },
    });
    await this.bot.idle();
  }

  /** The texts the bot sent or edited, oldest first. */
  texts(): string[] {
    return this.telegram
      .filter((call) => call.method === 'sendMessage' || call.method === 'editMessageText')
      .map((call) => String(call.body.text));
  }

  last(): string {
    return this.texts().at(-1) ?? '';
  }

  buttons(): Array<{ text: string; callback_data?: string; url?: string }> {
    const shown = this.telegram
      .filter((call) => call.method === 'sendMessage' || call.method === 'editMessageText')
      .at(-1);
    const markup = shown?.body.reply_markup as
      { inline_keyboard?: Array<Array<{ text: string; callback_data?: string; url?: string }>> } | undefined;
    return (markup?.inline_keyboard ?? []).flat();
  }

  buttonData(label: string): string | undefined {
    return this.buttons().find((button) => button.text.includes(label))?.callback_data;
  }

  placements(): BackendCall[] {
    return this.backendCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/orders'));
  }

  private problem(status: number, code: string, extra: Record<string, unknown> = {}): Response {
    return Response.json(
      { type: 'about:blank', title: code, status, code, detail: `${code} detail`, requestId: 'r', ...extra },
      { status },
    );
  }

  private backend(url: string, init: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    const pathAndQuery = `${parsed.pathname}${parsed.search}`;
    const headers = init.headers as Record<string, string>;
    const bodyText = typeof init.body === 'string' ? init.body : '';
    // The check the real backend makes: the header's parts, a fresh time, a nonce never seen, and the HMAC of the canonical text.
    const signature = /^keyId=([a-z0-9-]+),t=(\d+),n=([A-Za-z0-9_-]{22}),v1=([0-9a-f]{64})$/.exec(
      headers[SIGNATURE_HEADER] ?? '',
    );
    if (!signature) return Promise.resolve(this.problem(401, 'UNAUTHORIZED'));
    const [, keyId, time, nonce, mac] = signature;
    const expected = new Bun.CryptoHasher('sha256', SERVICE_KEY)
      .update(
        canonicalText({
          method: init.method ?? 'GET',
          pathAndQuery,
          body: bodyText,
          timestamp: Number(time),
          nonce: nonce!,
        }),
      )
      .digest('hex');
    if (
      keyId !== 'user-bot' ||
      mac !== expected ||
      Math.abs(Number(time) - this.now / 1000) > 60 ||
      this.nonces.has(nonce!)
    ) {
      return Promise.resolve(this.problem(401, 'UNAUTHORIZED'));
    }
    this.nonces.add(nonce!);

    const method = init.method ?? 'GET';
    const body: unknown = bodyText === '' ? undefined : JSON.parse(bodyText);
    this.backendCalls.push({ method, path: parsed.pathname, body, idempotencyKey: headers['idempotency-key'] ?? null });
    return Promise.resolve(this.route(method, parsed, body, headers['idempotency-key']));
  }

  private route(method: string, url: URL, body: unknown, key: string | undefined): Response {
    const path = url.pathname;
    if (method === 'POST' && path === '/bot/v1/links') {
      const input = body as { token: string; telegramUserId: number; replace?: boolean };
      if (input.token !== LINK_TOKEN) return this.problem(410, 'TOKEN_INVALID');
      if (this.linkedElsewhere && input.replace !== true) {
        return this.problem(409, 'ALREADY_LINKED', { currentAccount: 'Old <Shop>', newAccount: 'Sam <Store>' });
      }
      this.linkedElsewhere = false;
      this.linked.add(input.telegramUserId);
      return Response.json({ account: { id: 55, name: 'Sam <Store>', rank: { kind: 'merchant' } } });
    }
    const match = /^\/bot\/v1\/users\/(\d+)\/(.+)$/.exec(path);
    if (!match) return this.problem(404, 'NOT_FOUND');
    const userId = Number(match[1]);
    const rest = match[2]!;
    if (rest === 'link' && method === 'DELETE') {
      this.linked.delete(userId);
      return new Response(null, { status: 204 });
    }
    if (!this.linked.has(userId)) return this.problem(404, 'NOT_LINKED');
    if (rest === 'reachable') return new Response(null, { status: 204 });
    if (rest === 'account') {
      return Response.json({
        id: 55,
        name: 'Sam <Store>',
        rank: this.retail ? { name: 'Retail', kind: 'retail' } : { name: 'Gold', kind: 'merchant' },
        currency: 'USD',
        wallet: {
          available: this.available,
          balance: this.available,
          reserved: '0.0000',
          creditLimit: null,
          frozen: false,
        },
        canOrder: this.canOrder,
      });
    }
    if (rest === 'categories') return Response.json([{ id: 3, name: 'Apple', serviceCount: 1 }]);
    if (rest === 'services') {
      const {
        info: _i,
        minQty: _a,
        maxQty: _b,
        qtyOptions: _q,
        fields: _f,
        orderable: _o,
        shopPath: _s,
        ...row
      } = service;
      return Response.json([{ ...row, price: this.price }], { headers: { 'x-total-count': '1' } });
    }
    if (rest === 'services/search') {
      const phrases = url.searchParams.get('phrases');
      const candidates = url.searchParams.get('ids');
      const limit = url.searchParams.get('limit');
      this.searches.push({
        q: url.searchParams.get('q'),
        spoken: url.searchParams.get('spoken'),
        ...(phrases === null ? {} : { phrases }),
        ...(candidates === null ? {} : { ids: candidates }),
        ...(limit === null ? {} : { limit }),
      });
      if ((phrases !== null || candidates !== null) && this.refusePhrases) {
        return this.problem(422, 'VALIDATION_FAILED');
      }
      const {
        info: _i,
        minQty: _a,
        maxQty: _b,
        qtyOptions: _q,
        fields: _f,
        orderable: _o,
        shopPath: _s,
        ...row
      } = service;
      return Response.json(
        Array.from({ length: this.found }, (_, index) => ({ ...row, id: service.id + index, price: this.price })),
      );
    }
    if (rest === `services/${service.id}`)
      return Response.json({ ...service, price: this.price, bulkImeis: !this.retail });
    if (rest === 'orders' && method === 'GET') {
      const rows = [...this.placed.values()].flat();
      const q = url.searchParams.get('q');
      const found = q === null ? rows : rows.filter((row) => row.imei === q || String(row.id) === q);
      return Response.json(found, { headers: { 'x-total-count': String(found.length) } });
    }
    if (rest === 'orders/quote' && method === 'POST') {
      const input = body as { quantity?: number; imeis?: string[] };
      if (this.failQuote) {
        this.failQuote = false;
        return this.problem(422, 'INVALID_IMEI', {
          errors: [{ field: 'inputs.imei', code: 'invalid_imei', message: 'This IMEI is not accepted.' }],
        });
      }
      const orders = input.imeis?.length ?? 1;
      const cents = Math.round(Number(this.price) * 10_000) * (input.quantity ?? 1) * orders;
      const tax = this.retail ? Math.round(cents * 0.2) : 0;
      const wire = (units: number): string => (units / 10_000).toFixed(4);
      this.quotes += 1;
      return Response.json({
        quoteId: this.retail ? `q${this.quotes}` : null,
        orders,
        subtotal: wire(cents),
        tax: wire(tax),
        total: wire(cents + tax),
        currency: 'USD',
        available: this.available,
        consent: this.retail
          ? {
              purposes: ['terms', 'privacy', 'withdrawal_waiver'],
              documents: [
                { purpose: 'terms', title: 'Terms of service', path: '/pages/terms' },
                { purpose: 'privacy', title: 'Privacy policy', path: 'https://evil.example/privacy' },
              ],
            }
          : null,
      });
    }
    if (rest === 'orders' && method === 'POST') {
      if (key === undefined) return this.problem(422, 'VALIDATION_FAILED');
      const replay = this.placed.get(key);
      if (replay) return Response.json({ orders: replay }, { status: 201 });
      const fail = this.failPlacement;
      this.failPlacement = undefined;
      const input = body as { inputs: Record<string, string>; imeis?: string[] };
      if (this.retail) {
        const sent = body as { quoteId?: string; consent?: boolean };
        // The checkout refuses a payment without the buyer's acceptance, and one for a checkout that ran out.
        if (sent.consent !== true)
          return this.problem(422, 'VALIDATION_FAILED', {
            errors: [{ field: 'consent', code: 'required', message: 'Accept the terms before paying.' }],
          });
        if (sent.quoteId !== `q${this.quotes}` || this.expireQuote) {
          this.expireQuote = false;
          return this.problem(409, 'INVALID_TRANSITION');
        }
      }
      const make = (): ReturnType<typeof orderRow>[] => {
        const made = (input.imeis ?? [input.inputs.imei ?? '']).map((imei) => orderRow((this.nextOrderId += 1), imei));
        this.placed.set(key, made);
        return made;
      };
      if (fail === 'unreachable') {
        // The order is placed, and the answer is lost on the way back.
        make();
        throw new TypeError('connection reset');
      }
      if (fail === 'price') {
        this.price = '12.5000';
        return this.problem(409, 'PRICE_CHANGED', { listedPrice: '10.0000', currentPrice: '12.5000' });
      }
      if (fail === 'funds') return this.problem(402, 'INSUFFICIENT_FUNDS');
      if (fail === 'validation') {
        return this.problem(422, 'VALIDATION_FAILED', {
          errors: [{ field: 'inputs.imei', code: 'invalid_imei', message: 'This IMEI is blacklisted.' }],
        });
      }
      return Response.json({ orders: make() }, { status: 201 });
    }
    const order = /^orders\/(\d+)(\/cancel)?$/.exec(rest);
    if (order) {
      const row = [...this.placed.values()].flat().find((placed) => placed.id === Number(order[1]));
      if (!row) return this.problem(404, 'NOT_FOUND');
      if (order[2]) return new Response(null, { status: 204 });
      return Response.json({
        ...row,
        status: 'completed',
        completedAt: '2026-12-08T11:00:00.000Z',
        result: { code: 'UNLOCK <CODE> 12345678', comment: null, fileId: null },
        answers: [{ key: 'imei', label: 'IMEI', value: row.imei }],
        events: [{ id: 1, type: 'completed', message: 'Completed', createdAt: '2026-12-08T11:00:00.000Z' }],
        canCancel: false,
        cancelUntil: null,
      });
    }
    return this.problem(404, 'NOT_FOUND');
  }
}
