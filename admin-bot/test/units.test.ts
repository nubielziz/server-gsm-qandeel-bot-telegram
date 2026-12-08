import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError } from '@gsm-bots/shared';
import { KNOWN_KINDS, type Notice, noticeSchema } from '../src/backend/schemas';
import { consoleUrl } from '../src/bot/links';
import { MAX_MESSAGE, noticeText, packNotices } from '../src/bot/screens';
import { chatWants, loadConfig } from '../src/config';
import { BOT_TOKEN, GROUP, OWNER, SERVICE_KEY } from './harness';

const notice = (extra: Partial<Notice> = {}): Notice =>
  noticeSchema.parse({
    stream: 'orders',
    position: 1,
    kind: 'order_new',
    occurredAt: '2026-12-08T09:58:12.000Z',
    title: 'New order #1042',
    lines: ['Service: iPhone unlock', 'Amount: 12.00 USD'],
    link: '/orders?order=1042',
    ...extra,
  });

describe('links', () => {
  test('only a plain path of a configured console becomes a link', () => {
    expect(consoleUrl('https://console.example', '/orders?order=1&tab=x#events')).toBe(
      'https://console.example/orders?order=1&tab=x#events',
    );
    expect(consoleUrl('https://console.example', '/')).toBe('https://console.example/');
    expect(consoleUrl(undefined, '/orders')).toBeUndefined();
    for (const path of ['//evil.example', 'https://evil.example', '/a b', '/a\\b', '/a\nb', 'x', '', null, undefined]) {
      expect(consoleUrl('https://console.example', path)).toBeUndefined();
    }
  });
});

describe('the schema of a notice', () => {
  test('the stream is a plain label, the place a positive whole number, the kind a word', () => {
    expect(noticeSchema.safeParse(notice({ stream: 'staff_orders' })).success).toBe(true);
    expect(noticeSchema.safeParse(notice({ kind: 'kind_of_2027' })).success).toBe(true);
    for (const bad of [
      { stream: 'Orders' },
      { stream: 'a'.repeat(33) },
      { stream: 'a-b' },
      { stream: '' },
      { position: 0 },
      { position: 1.5 },
      { position: -3 },
      { position: 2 ** 60 },
      { kind: 'Order New' },
      { kind: '' },
      { title: '' },
      { link: 5 },
      { lines: [5] },
    ]) {
      expect(noticeSchema.safeParse({ ...notice(), ...bad }).success).toBe(false);
    }
  });

  test('fields the bot does not know are dropped, not trusted', () => {
    const parsed = noticeSchema.parse({ ...notice(), chatId: 1, html: '<b>x</b>' });
    expect(Object.keys(parsed).sort()).toEqual(['kind', 'lines', 'link', 'occurredAt', 'position', 'stream', 'title']);
  });
});

describe('the text of a notice', () => {
  test('a time that is not a time is left out; a time with an offset is shown in UTC', () => {
    expect(noticeText(notice({ occurredAt: 'yesterday around noon' }))).not.toContain('🕒');
    expect(noticeText(notice({ occurredAt: '2026-12-08T12:58:12+03:00' }))).toContain('🕒 2026-12-08 09:58 UTC');
  });

  test('a title is one line of at most 200 characters', () => {
    const text = noticeText(notice({ title: `Order\n#7 ${'t'.repeat(400)}`, lines: [] }));
    expect(text.split('\n')).toHaveLength(2);
    expect(text.split('\n')[0]!.length).toBeLessThanOrEqual('🆕 <b></b>'.length + 200);
    expect(text).toContain('Order #7 ttt');
  });

  test('a link in the text is escaped as an attribute', () => {
    expect(noticeText(notice(), 'https://console.example/orders?a=1&b=2')).toEndWith(
      '<a href="https://console.example/orders?a=1&amp;b=2">Open in the console</a>',
    );
  });

  test('a cut never ends inside a character of two code units', () => {
    const text = noticeText(notice({ lines: Array.from({ length: 12 }, () => '😀'.repeat(150)) }), undefined, 700);
    expect(text.length).toBeLessThanOrEqual(700);
    expect(text.isWellFormed()).toBe(true);
    expect(text).toContain('…');
  });
});

describe('packing', () => {
  test('as many whole notices as fit, from the start of the list, and never none', () => {
    const many = Array.from({ length: 100 }, (_, index) =>
      notice({ position: index + 1, title: `Order #${index + 1}` }),
    );
    const packed = packNotices(many);
    expect(packed.count).toBeGreaterThan(10);
    expect(packed.count).toBeLessThan(100);
    expect(packed.screen.html.length).toBeLessThanOrEqual(MAX_MESSAGE);
    expect(packed.screen.html.split('\n\n')).toHaveLength(packed.count);
    // One more would not have fitted.
    const one = noticeText(many[packed.count]!);
    expect(packed.screen.html.length + 2 + one.length).toBeGreaterThan(MAX_MESSAGE);
    // A small limit still takes the first notice whole.
    expect(packNotices(many, undefined, 150).count).toBe(1);
    expect(() => packNotices([])).toThrow();
  });

  test('one notice has its link as a button; several have theirs in the text', () => {
    const one = packNotices([notice()], 'https://console.example');
    expect(one.screen.keyboard).toEqual([
      [{ text: 'Open in the console', url: 'https://console.example/orders?order=1042' }],
    ]);
    expect(one.screen.html).not.toContain('href');
    const two = packNotices([notice(), notice({ position: 2 })], 'https://console.example');
    expect(two.count).toBe(2);
    expect(two.screen.keyboard).toBeUndefined();
    expect(two.screen.html.match(/href=/g)).toHaveLength(2);
  });
});

describe('config', () => {
  const env = {
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    BACKEND_ORIGIN: 'https://api.example',
    BOT_SERVICE_KEY: SERVICE_KEY,
    NOTIFY_CHAT_IDS: `${OWNER}, ${GROUP}`,
  };
  const refuse = (change: Record<string, string | undefined>): string => {
    try {
      loadConfig({ ...env, ...change });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      return (error as Error).message;
    }
    throw new Error('accepted');
  };

  test('the smallest configuration polls, listens on the loopback only, protects notices and sends every kind', () => {
    const config = loadConfig(env);
    expect(config.telegram.mode).toBe('polling');
    expect(config.http).toEqual({ host: '127.0.0.1', port: 8082 });
    expect(config.backend.keyId).toBe('admin-bot');
    const every = { kinds: [...KNOWN_KINDS], later: true };
    expect(config.notify).toEqual({
      chats: [
        { id: OWNER, ...every },
        { id: GROUP, ...every },
      ],
      sendIntervalSeconds: 3,
      pollSeconds: 3,
      protectContent: true,
    });
    expect(config.console.origin).toBeUndefined();
  });

  test('the chats are 1 to 20 different whole numbers, and a refusal never shows them', () => {
    expect(refuse({ NOTIFY_CHAT_IDS: undefined })).toContain('NOTIFY_CHAT_IDS');
    for (const bad of ['', ' ', 'abc', '12,', '1.5', '0', '12 34', '@staff_group', '99999999999999999999', '12;34']) {
      expect(refuse({ NOTIFY_CHAT_IDS: bad })).toContain('NOTIFY_CHAT_IDS');
    }
    expect(refuse({ NOTIFY_CHAT_IDS: '4242424242,x' })).not.toContain('4242424242');
    expect(refuse({ NOTIFY_CHAT_IDS: `${OWNER},${OWNER}` })).toContain('twice');
    const twenty = Array.from({ length: 20 }, (_, index) => String(-1000 - index)).join(',');
    expect(loadConfig({ ...env, NOTIFY_CHAT_IDS: twenty }).notify.chats).toHaveLength(20);
    expect(refuse({ NOTIFY_CHAT_IDS: `${twenty},77` })).toContain('1 to 20');
  });

  test('the kinds are a subset of the known ones', () => {
    // With a list, every chat gets exactly its kinds, in the fixed order, and no kind of a newer backend.
    expect(loadConfig({ ...env, NOTICE_KINDS: 'amount_changed, order_new' }).notify.chats).toEqual([
      { id: OWNER, kinds: ['order_new', 'amount_changed'], later: false },
      { id: GROUP, kinds: ['order_new', 'amount_changed'], later: false },
    ]);
    expect(loadConfig({ ...env, NOTICE_KINDS: ' ' }).notify.chats[0]?.later).toBe(true);
    expect(refuse({ NOTICE_KINDS: 'order_new,everything' })).toContain('NOTICE_KINDS');
    expect(refuse({ NOTICE_KINDS: 'order_new,' })).toContain('NOTICE_KINDS');
  });

  test('a chat may have kinds of its own, and "other" is every kind no chat names', () => {
    const chatsOf = (ids: string, kinds?: string) =>
      loadConfig({ ...env, NOTIFY_CHAT_IDS: ids, ...(kinds === undefined ? {} : { NOTICE_KINDS: kinds }) }).notify
        .chats;
    // Two groups: the amounts in one, everything else (also a kind added later) in the other.
    expect(chatsOf(`${GROUP}:amount_changed, ${OWNER}:other`)).toEqual([
      { id: GROUP, kinds: ['amount_changed'], later: false },
      { id: OWNER, kinds: ['order_new', 'order_completed', 'order_attention'], later: true },
    ]);
    // A list is kept in the fixed order; a kind may go to two chats; a chat without a list gets everything.
    expect(chatsOf(`${GROUP}:amount_changed+order_attention,${OWNER}:order_attention+other,77`)).toEqual([
      { id: GROUP, kinds: ['order_attention', 'amount_changed'], later: false },
      { id: OWNER, kinds: ['order_new', 'order_completed', 'order_attention'], later: true },
      { id: 77, kinds: ['order_new', 'order_completed', 'order_attention', 'amount_changed'], later: true },
    ]);
    // A kind that NOTICE_KINDS leaves off goes to no chat, and then no kind of a newer backend is sent either.
    expect(chatsOf(`${GROUP}:amount_changed,${OWNER}:other`, 'amount_changed,order_new')).toEqual([
      { id: GROUP, kinds: ['amount_changed'], later: false },
      { id: OWNER, kinds: ['order_new'], later: false },
    ]);
    // A kind no chat names is simply not sent.
    expect(chatsOf(`${GROUP}:amount_changed,${OWNER}:order_new`).flatMap((chat) => chat.kinds)).toEqual([
      'amount_changed',
      'order_new',
    ]);
    for (const bad of [
      `${GROUP}:`,
      `${GROUP}:everything`,
      `${GROUP}:amount_changed+`,
      `${GROUP}:amount_changed order_new`,
      `${GROUP}:Amount_Changed`,
      `${GROUP}::other`,
      `:other`,
    ]) {
      expect(refuse({ NOTIFY_CHAT_IDS: bad })).toContain('NOTIFY_CHAT_IDS');
    }
    expect(refuse({ NOTIFY_CHAT_IDS: `${GROUP}:other,${GROUP}:amount_changed` })).toContain('twice');
    // A chat that could never get a notice is a mistake of the configuration, said without the chat's id.
    const none = refuse({ NOTIFY_CHAT_IDS: `${GROUP}:amount_changed,${OWNER}:other`, NOTICE_KINDS: 'amount_changed' });
    expect(none).toContain('no notice');
    expect(none).not.toContain(String(OWNER));
    expect(refuse({ NOTIFY_CHAT_IDS: '4242424242:everything' })).not.toContain('4242424242');
  });

  test('a chat gets a kind it lists, and a kind of a newer backend only when it gets the rest', () => {
    const amounts = { kinds: ['amount_changed'], later: false } as const;
    const rest = { kinds: ['order_new'], later: true } as const;
    expect(chatWants(amounts, 'amount_changed')).toBe(true);
    expect(chatWants(amounts, 'order_new')).toBe(false);
    expect(chatWants(amounts, 'ticket_opened')).toBe(false);
    expect(chatWants(rest, 'order_new')).toBe(true);
    expect(chatWants(rest, 'amount_changed')).toBe(false);
    expect(chatWants(rest, 'ticket_opened')).toBe(true);
  });

  test('the token and the key are this bot’s own', () => {
    expect(refuse({ TELEGRAM_BOT_TOKEN: undefined })).toContain('TELEGRAM_BOT_TOKEN');
    expect(refuse({ USER_BOT_TELEGRAM_TOKEN: BOT_TOKEN })).toContain('user bot');
    expect(refuse({ ALERTS_TELEGRAM_BOT_TOKEN: BOT_TOKEN })).toContain('alerts bot');
    expect(refuse({ USER_BOT_TELEGRAM_TOKEN: BOT_TOKEN })).not.toContain(BOT_TOKEN);
    expect(refuse({ USER_BOT_SERVICE_KEY: SERVICE_KEY })).toContain('BOT_SERVICE_KEY');
    expect(refuse({ BOT_SERVICE_KEY_ID: 'user-bot' })).toContain('BOT_SERVICE_KEY_ID');
    expect(refuse({ BOT_SERVICE_KEY: 'too-short-key' })).not.toContain('too-short-key');
    // Another bot's token given as a file is compared too.
    const folder = mkdtempSync(join(tmpdir(), 'admin-bot-test-'));
    const file = join(folder, 'user_bot_token');
    writeFileSync(file, `${BOT_TOKEN}\n`);
    expect(refuse({ USER_BOT_TELEGRAM_TOKEN_FILE: file })).toContain('user bot');
    const other = '987654321:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    expect(
      loadConfig({ ...env, USER_BOT_TELEGRAM_TOKEN: other, ALERTS_TELEGRAM_BOT_TOKEN: other }).telegram.botToken,
    ).toBe(BOT_TOKEN);
  });

  test('secrets may come from files, and never both ways at once', () => {
    const folder = mkdtempSync(join(tmpdir(), 'admin-bot-test-'));
    writeFileSync(join(folder, 'token'), `${BOT_TOKEN}\n`);
    writeFileSync(join(folder, 'key'), `${SERVICE_KEY}\n`);
    const { TELEGRAM_BOT_TOKEN: _token, BOT_SERVICE_KEY: _key, ...rest } = env;
    const config = loadConfig({
      ...rest,
      TELEGRAM_BOT_TOKEN_FILE: join(folder, 'token'),
      BOT_SERVICE_KEY_FILE: join(folder, 'key'),
    });
    expect(config.telegram.botToken).toBe(BOT_TOKEN);
    expect(config.backend.key).toBe(SERVICE_KEY);
    expect(refuse({ TELEGRAM_BOT_TOKEN_FILE: join(folder, 'token') })).toContain('not both');
    expect(refuse({ BOT_SERVICE_KEY: undefined, BOT_SERVICE_KEY_FILE: join(folder, 'missing') })).toContain(
      'BOT_SERVICE_KEY_FILE',
    );
  });

  test('the backend is https unless plain http is allowed; the console is always https', () => {
    expect(refuse({ BACKEND_ORIGIN: 'http://api.internal' })).toContain('BACKEND_ORIGIN');
    expect(refuse({ BACKEND_ORIGIN: 'https://user:pw@api.example' })).not.toContain('pw');
    expect(refuse({ BACKEND_ORIGIN: 'https://api.example/path' })).toContain('BACKEND_ORIGIN');
    expect(
      loadConfig({ ...env, BACKEND_ORIGIN: 'http://api.internal:3000', BACKEND_ALLOW_HTTP: 'true' }).backend.origin,
    ).toBe('http://api.internal:3000');
    expect(loadConfig({ ...env, CONSOLE_ORIGIN: 'https://console.example:8443' }).console.origin).toBe(
      'https://console.example:8443',
    );
    expect(refuse({ CONSOLE_ORIGIN: 'http://console.example', BACKEND_ALLOW_HTTP: 'true' })).toContain(
      'CONSOLE_ORIGIN',
    );
    expect(refuse({ CONSOLE_ORIGIN: 'https://console.example/orders' })).toContain('CONSOLE_ORIGIN');
  });

  test('numbers and switches are checked', () => {
    expect(refuse({ SEND_INTERVAL_SECONDS: '0' })).toContain('SEND_INTERVAL_SECONDS');
    expect(refuse({ SEND_INTERVAL_SECONDS: '2.5' })).toContain('SEND_INTERVAL_SECONDS');
    expect(refuse({ NOTICE_POLL_SECONDS: '301' })).toContain('NOTICE_POLL_SECONDS');
    expect(refuse({ PROTECT_CONTENT: 'yes' })).toContain('PROTECT_CONTENT');
    expect(refuse({ LOG_LEVEL: 'loud' })).toContain('LOG_LEVEL');
    expect(refuse({ UPDATES_MODE: 'push' })).toContain('UPDATES_MODE');
    const config = loadConfig({ ...env, SEND_INTERVAL_SECONDS: '5', PROTECT_CONTENT: 'false' });
    expect(config.notify.sendIntervalSeconds).toBe(5);
    expect(config.notify.protectContent).toBe(false);
  });

  test('webhook mode needs a strong secret and a public https origin', () => {
    expect(refuse({ UPDATES_MODE: 'webhook' })).toContain('WEBHOOK_SECRET');
    const config = loadConfig({
      ...env,
      UPDATES_MODE: 'webhook',
      WEBHOOK_SECRET: 's'.repeat(40),
      WEBHOOK_PUBLIC_ORIGIN: 'https://bot.example',
    });
    expect(config.telegram.webhook).toEqual({
      url: 'https://bot.example/telegram/admin-bot',
      path: '/telegram/admin-bot',
      secret: 's'.repeat(40),
    });
    expect(
      refuse({ UPDATES_MODE: 'webhook', WEBHOOK_SECRET: 'short', WEBHOOK_PUBLIC_ORIGIN: 'https://bot.example' }),
    ).toContain('WEBHOOK_SECRET');
  });
});
