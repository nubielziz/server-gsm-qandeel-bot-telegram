import { describe, expect, test } from 'bun:test';
import {
  KeyedSerialQueue,
  Pacer,
  RateLimiter,
  RecentIds,
  TelegramApi,
  TelegramError,
  WEBHOOK_SECRET_HEADER,
  createLogger,
  createWebhookHandler,
  escapeHtml,
  html,
  isWebhookSecret,
  readSecret,
  redactText,
  secretsEqual,
  updateSchema,
  userTag,
} from '../src';

const TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const silent = createLogger({ level: 'error', sink: () => undefined });

describe('log', () => {
  test('a bot token and a long opaque token never reach a line', () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
    logger.info(`calling https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      authorization: 'Bearer abc',
      nested: { sessionToken: 'x', note: `key ${'k'.repeat(40)}` },
      error: new Error(`failed for ${TOKEN}`),
    });
    const line = lines.join('\n');
    expect(line).not.toContain(TOKEN);
    expect(line).not.toContain('k'.repeat(40));
    expect(line).not.toContain('Bearer abc');
    expect(JSON.parse(lines[0]!)).toMatchObject({
      authorization: '[redacted]',
      nested: { sessionToken: '[redacted]' },
    });
  });

  test('levels below the configured one are dropped', () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'warn', sink: (line) => lines.push(line) });
    logger.info('quiet');
    logger.child('part').warn('loud');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'warn', component: 'part' });
  });

  test('a user tag is stable, short and depends on the salt', () => {
    expect(userTag(42, 'a')).toBe(userTag(42, 'a'));
    expect(userTag(42, 'a')).not.toBe(userTag(42, 'b'));
    expect(userTag(42, 'a')).toMatch(/^[0-9a-f]{10}$/);
    expect(redactText('short text')).toBe('short text');
  });
});

describe('secrets', () => {
  test('both forms at once are refused, and an empty value too', () => {
    expect(() => readSecret({ A: 'x', A_FILE: '/tmp/none' }, 'A')).toThrow('not both');
    expect(() => readSecret({ A: '   ' }, 'A')).toThrow('empty');
    expect(readSecret({}, 'A')).toBeUndefined();
    expect(readSecret({ A: ' value\n' }, 'A')).toBe('value');
  });

  test('comparison is by content', () => {
    expect(secretsEqual('same', 'same')).toBe(true);
    expect(secretsEqual('same', 'other')).toBe(false);
    expect(secretsEqual('', 'x')).toBe(false);
  });
});

describe('limits', () => {
  test('a bucket empties, refuses, and refills with time', () => {
    let now = 0;
    const limiter = new RateLimiter({ capacity: 2, refillPerSecond: 1 }, () => now);
    expect(limiter.take('u').allowed).toBe(true);
    expect(limiter.take('u').allowed).toBe(true);
    const refused = limiter.take('u');
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBe(1);
    expect(limiter.take('other').allowed).toBe(true);
    now = 1000;
    expect(limiter.take('u').allowed).toBe(true);
    limiter.giveBack('u');
    expect(limiter.take('u').allowed).toBe(true);
  });

  test('the number of remembered keys is capped', () => {
    const limiter = new RateLimiter({ capacity: 1, refillPerSecond: 1, maxKeys: 3 }, () => 0);
    for (let key = 0; key < 10; key += 1) limiter.take(String(key));
    expect(limiter.size).toBe(3);
  });

  test('tasks of one key run in order, an error does not stop the next, and a flood is refused', async () => {
    const queue = new KeyedSerialQueue(3);
    const seen: string[] = [];
    const errors: unknown[] = [];
    const slow = (name: string, ms: number) => async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      seen.push(name);
    };
    expect(queue.push('a', slow('a1', 20), (error) => errors.push(error))).toBe(true);
    expect(
      queue.push(
        'a',
        () => Promise.reject(new Error('boom')),
        (error) => errors.push(error),
      ),
    ).toBe(true);
    expect(queue.push('a', slow('a3', 0), (error) => errors.push(error))).toBe(true);
    expect(queue.push('a', slow('a4', 0), (error) => errors.push(error))).toBe(false);
    expect(queue.push('b', slow('b1', 0), (error) => errors.push(error))).toBe(true);
    await queue.idle();
    expect(seen).toEqual(['b1', 'a1', 'a3']);
    expect(errors).toHaveLength(1);
  });

  test('recent ids are remembered up to the capacity', () => {
    const recent = new RecentIds(2);
    expect(recent.add(1)).toBe(true);
    expect(recent.add(1)).toBe(false);
    recent.add(2);
    recent.add(3);
    expect(recent.add(1)).toBe(true);
  });

  test('a pacer spaces its turns', async () => {
    let now = 0;
    const waits: number[] = [];
    const pacer = new Pacer(
      10,
      () => now,
      (ms) => {
        waits.push(ms);
        now += ms;
        return Promise.resolve();
      },
    );
    await pacer.turn();
    await pacer.turn();
    await pacer.turn();
    expect(waits).toEqual([100, 100]);
  });
});

describe('html', () => {
  test('values are escaped and fixed parts are kept', () => {
    expect(escapeHtml('<b>&"')).toBe('&lt;b&gt;&amp;&quot;');
    expect(html`<b>${'<i>x</i>'}</b> ${7} ${html`<i>ok</i>`}`.html).toBe('<b>&lt;i&gt;x&lt;/i&gt;</b> 7 <i>ok</i>');
  });
});

describe('telegram api', () => {
  const answer = (body: unknown, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

  test('a token of the wrong shape is refused without being repeated', () => {
    expect(() => new TelegramApi({ token: 'not-a-token', logger: silent })).toThrow(/does not look like/);
  });

  test('an error carries the method and Telegram’s words, never the token or the address', async () => {
    const api = new TelegramApi({
      token: TOKEN,
      logger: silent,
      fetch: (() =>
        answer(
          { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' },
          403,
        )) as unknown as typeof fetch,
    });
    const error = await api.sendMessage(1, 'hi').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TelegramError);
    const refused = error as TelegramError;
    expect(refused.unreachableChat).toBe(true);
    expect(refused.retryable).toBe(false);
    expect(`${refused.message} ${refused.stack ?? ''}`).not.toContain(TOKEN);
  });

  test('a network failure names no address', async () => {
    const api = new TelegramApi({
      token: TOKEN,
      logger: silent,
      fetch: (() =>
        Promise.reject(
          new TypeError(`fetch failed for https://api.telegram.org/bot${TOKEN}/getMe`),
        )) as unknown as typeof fetch,
    });
    const error = (await api.getMe().catch((caught: unknown) => caught)) as TelegramError;
    expect(error.code).toBe(0);
    expect(error.retryable).toBe(true);
    expect(error.message).not.toContain(TOKEN);
  });

  test('a message is sent as HTML with previews off, and updates that do not fit are skipped by id', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const api = new TelegramApi({
      token: TOKEN,
      logger: silent,
      fetch: ((url: string, init: RequestInit) => {
        calls.push({ url, body: JSON.parse(init.body as string) as Record<string, unknown> });
        if (url.endsWith('/getUpdates')) {
          return answer({
            ok: true,
            result: [
              {
                update_id: 5,
                message: {
                  message_id: 1,
                  chat: { id: 9, type: 'private' },
                  date: 1,
                  text: 'hi',
                  from: { id: 9, is_bot: false },
                },
              },
              { update_id: 6, message: { message_id: 'bad' } },
              { nothing: true },
            ],
          });
        }
        return answer({ ok: true, result: { message_id: 77 } });
      }) as unknown as typeof fetch,
    });
    expect(await api.sendMessage(9, '<b>x</b>', { keyboard: [[{ text: 'a', callback_data: 'm' }]] })).toBe(77);
    expect(calls[0]!.body).toMatchObject({
      chat_id: 9,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
    const updates = await api.getUpdates(undefined, 0);
    expect(updates.map((entry) => [entry.updateId, entry.update !== undefined])).toEqual([
      [5, true],
      [6, false],
    ]);
  });
});

describe('telegram files', () => {
  const described = (result: unknown): Response =>
    new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });

  /** An API whose `getFile` answers `file` and whose download answers `bytes`; the addresses asked for are recorded. */
  function files(file: unknown, bytes: number | Error) {
    const asked: string[] = [];
    const api = new TelegramApi({
      token: TOKEN,
      logger: silent,
      fetch: ((url: string) => {
        asked.push(url);
        if (url.endsWith('/getFile')) return Promise.resolve(described(file));
        if (bytes instanceof Error) return Promise.reject(bytes);
        // Sent in pieces, the way a network delivers a file.
        const piece = new Uint8Array(1000).fill(7);
        let left = bytes;
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (left <= 0) return controller.close();
                controller.enqueue(piece.subarray(0, Math.min(left, piece.length)));
                left -= piece.length;
              },
            }),
          ),
        );
      }) as unknown as typeof fetch,
    });
    return { api, asked };
  }

  test('a file is downloaded into memory from the file address of the bot', async () => {
    const { api, asked } = files({ file_id: 'f', file_path: 'voice/file_12.oga', file_size: 2500 }, 2500);
    const bytes = await api.downloadFile('f', 10_000);
    expect(bytes.byteLength).toBe(2500);
    expect(bytes.every((byte) => byte === 7)).toBe(true);
    expect(asked[1]).toBe(`https://api.telegram.org/file/bot${TOKEN}/voice/file_12.oga`);
  });

  test('a file larger than allowed is refused: by its stated size before the download, by its counted bytes during it', async () => {
    const stated = files({ file_path: 'voice/file_1.oga', file_size: 10_001 }, 10_001);
    const first = (await stated.api.downloadFile('f', 10_000).catch((caught: unknown) => caught)) as TelegramError;
    expect(first).toBeInstanceOf(TelegramError);
    expect(first.code).toBe(413);
    expect(stated.asked).toHaveLength(1);

    // No size, or a false one: the bytes that arrive are what counts.
    for (const file of [{ file_path: 'voice/file_1.oga' }, { file_path: 'voice/file_1.oga', file_size: 10 }]) {
      const lying = files(file, 50_000);
      const error = (await lying.api.downloadFile('f', 10_000).catch((caught: unknown) => caught)) as TelegramError;
      expect(error.code).toBe(413);
      expect(error.message).not.toContain(TOKEN);
    }
  });

  test('a file path that is not a plain path is never joined to the address', async () => {
    for (const path of [
      '../../bot/getMe',
      'voice/../../x',
      '/etc/passwd',
      'voice/a b.oga',
      'https://evil.example/x',
      'voice',
    ]) {
      const { api, asked } = files({ file_path: path }, 10);
      const error = (await api.downloadFile('f', 10_000).catch((caught: unknown) => caught)) as TelegramError;
      expect(error).toBeInstanceOf(TelegramError);
      expect(error.code).toBe(400);
      expect(asked).toHaveLength(1);
    }
    const none = files({ file_id: 'f' }, 10);
    expect(((await none.api.downloadFile('f', 10).catch((caught: unknown) => caught)) as TelegramError).code).toBe(400);
  });

  test('a failed download names no address and no token', async () => {
    const { api } = files(
      { file_path: 'voice/file_1.oga' },
      new TypeError(`fetch failed for https://api.telegram.org/file/bot${TOKEN}/voice/file_1.oga`),
    );
    const error = (await api.downloadFile('f', 10_000).catch((caught: unknown) => caught)) as TelegramError;
    expect(error.code).toBe(0);
    expect(`${error.message} ${error.stack ?? ''}`).not.toContain(TOKEN);
    expect(error.message).not.toContain('telegram.org');
  });

  test('a voice note is read from a message, with only the fields the bot uses', () => {
    const parsed = updateSchema.parse({
      update_id: 1,
      message: {
        message_id: 2,
        from: { id: 5, is_bot: false },
        chat: { id: 5, type: 'private' },
        date: 1,
        voice: { file_id: 'abc', file_unique_id: 'u', duration: 4, mime_type: 'audio/ogg', file_size: 9000 },
      },
    });
    expect(parsed.message?.voice).toEqual({ file_id: 'abc', duration: 4, mime_type: 'audio/ogg', file_size: 9000 });
    expect(parsed.message?.text).toBeUndefined();
  });
});

describe('webhook', () => {
  const secret = 's'.repeat(40);
  const update = { update_id: 1, message: { message_id: 1, chat: { id: 9, type: 'private' }, date: 1, text: 'hi' } };
  const post = (body: unknown, given?: string) =>
    new Request('https://bot.example/telegram/user-bot', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: given === undefined ? {} : { [WEBHOOK_SECRET_HEADER]: given },
    });

  test('only a request with the secret is handled, once per update id', async () => {
    const seen: number[] = [];
    const handler = createWebhookHandler(secret, (taken) => seen.push(taken.update_id), silent);
    expect((await handler(post(update))).status).toBe(401);
    expect((await handler(post(update, 'wrong'))).status).toBe(401);
    expect(
      (await handler(new Request('https://bot.example/x', { headers: { [WEBHOOK_SECRET_HEADER]: secret } }))).status,
    ).toBe(405);
    expect((await handler(post('{not json', secret))).status).toBe(400);
    expect((await handler(post({ strange: true }, secret))).status).toBe(200);
    expect(seen).toEqual([]);
    expect((await handler(post(update, secret))).status).toBe(200);
    expect((await handler(post(update, secret))).status).toBe(200);
    expect(seen).toEqual([1]);
  });

  test('the secret format', () => {
    expect(isWebhookSecret(secret)).toBe(true);
    expect(isWebhookSecret('short')).toBe(false);
    expect(isWebhookSecret(`${'a'.repeat(40)}!`)).toBe(false);
  });
});
