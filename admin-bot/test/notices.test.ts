import { describe, expect, test } from 'bun:test';
import { BackendError } from '../src/backend/client';
import { MAX_MESSAGE } from '../src/bot/screens';
import { MAX_TRIES, UNREACHABLE_PAUSE_MS } from '../src/notices';
import { GROUP, OWNER, STRANGER, World, refusal } from './harness';

/** The order numbers a message shows, in the order they stand in it. */
const numbers = (texts: readonly string[]): number[] =>
  texts.flatMap((text) => [...text.matchAll(/order #(\d+)/g)].map((match) => Number(match[1])));

describe('a notice', () => {
  test('goes to every configured chat and to no other, escaped, with its icon, its time and protection', async () => {
    const world = new World({ chatIds: [OWNER, GROUP] });
    world.push({ title: 'New order #1042 <b>x</b>', lines: ['Account: Zain & Sons "Hub"', 'Amount: 12.00 USD'] });
    await world.drain();
    expect(world.sent()).toHaveLength(2);
    expect(world.sent().map((call) => call.body.chat_id)).toEqual([OWNER, GROUP]);
    const text = world.texts(GROUP)[0]!;
    expect(text).toBe(
      [
        '🆕 <b>New order #1042 &lt;b&gt;x&lt;/b&gt;</b>',
        'Account: Zain &amp; Sons &quot;Hub&quot;',
        'Amount: 12.00 USD',
        '🕒 2026-12-08 09:58 UTC',
      ].join('\n'),
    );
    for (const call of world.sent()) expect(call.body).toMatchObject({ protect_content: true, parse_mode: 'HTML' });
    expect(world.acks).toEqual([{ orders: 1 }]);
  });

  test('the bot asks the backend for the feed and reports its place, and nothing else', async () => {
    const world = new World();
    world.push();
    await world.drain();
    await world.say('/status');
    await world.say('/help');
    expect(world.backendCalls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /bot/admin/v1/notices',
      'POST /bot/admin/v1/notices/ack',
    ]);
    expect(world.backendCalls[0]?.query).toBe('?limit=100');
    expect(world.backendCalls[1]?.body).toEqual({ positions: { orders: 1 } });
    // Every request carried its own nonce.
    expect(world.nonces.size).toBe(2);
  });

  test('each kind has its icon; a kind of a newer backend is shown with a plain one', async () => {
    const world = new World();
    world.push({ kind: 'order_completed', title: 'Order #7 completed' });
    world.push({ kind: 'order_attention', title: 'Order #8 needs attention', lines: ['Reason: supplier timeout'] });
    world.push({ kind: 'amount_changed', title: 'Balance changed', lines: ['Old: 10.00 USD', 'New: 60.00 USD'] });
    world.push({ kind: 'ticket_opened', title: 'A kind added later' });
    world.push({ kind: 'constructor', title: 'A kind named like a part of the language' });
    await world.drain();
    const text = world.texts().join('\n\n');
    expect(text).toContain('✅ <b>Order #7 completed</b>');
    expect(text).toContain('⚠️ <b>Order #8 needs attention</b>\nReason: supplier timeout');
    expect(text).toContain('💰 <b>Balance changed</b>\nOld: 10.00 USD\nNew: 60.00 USD');
    expect(text).toContain('🔔 <b>A kind added later</b>');
    expect(text).toContain('🔔 <b>A kind named like a part of the language</b>');
    expect(world.acked.orders).toBe(5);
  });

  test('without protection when PROTECT_CONTENT is off', async () => {
    const world = new World({ protectContent: false });
    world.push();
    await world.drain();
    expect(world.sent()[0]?.body).not.toHaveProperty('protect_content');
  });
});

describe('volume', () => {
  test('waiting notices are packed whole and in order, one message a chat every three seconds', async () => {
    const world = new World({ chatIds: [OWNER, GROUP] });
    for (let made = 0; made < 230; made += 1) world.push();
    await world.drain();
    for (const chat of [OWNER, GROUP]) {
      const sent = world.sent(chat);
      // 230 notices in far fewer messages, none over the limit.
      expect(sent.length).toBeGreaterThan(3);
      expect(sent.length).toBeLessThan(20);
      for (const call of sent) expect(String(call.body.text).length).toBeLessThanOrEqual(MAX_MESSAGE);
      // Every notice once, oldest first.
      expect(numbers(world.texts(chat))).toEqual(Array.from({ length: 230 }, (_, index) => 1001 + index));
      // No notice is cut: every part of every message starts with its title and ends with its time.
      for (const part of world.texts(chat).flatMap((text) => text.split('\n\n'))) {
        expect(part).toMatch(/^🆕 <b>New order #\d+<\/b>\n[\s\S]*\n🕒 2026-12-08 09:58 UTC$/);
      }
      // The pace: never two messages to one chat inside three seconds.
      for (let index = 1; index < sent.length; index += 1) {
        expect(sent[index]!.at - sent[index - 1]!.at).toBeGreaterThanOrEqual(3000);
      }
    }
    // The report moves forward only, and ends at the last notice.
    const reported = world.acks.map((ack) => (ack as { orders: number }).orders);
    expect(reported).toEqual([...reported].sort((a, b) => a - b));
    expect(world.acked.orders).toBe(230);
  });

  test('a round that comes before the chat may be written to again sends nothing', async () => {
    const world = new World();
    for (let made = 0; made < 60; made += 1) world.push();
    const first = await world.feed.round();
    expect(world.sent()).toHaveLength(1);
    expect(first.nextAt).toBe(world.now + 3000);
    world.now += 1000;
    await world.feed.round();
    expect(world.sent()).toHaveLength(1);
    world.now += 2000;
    await world.feed.round();
    expect(world.sent()).toHaveLength(2);
  });

  test('the pace is configurable', async () => {
    const world = new World({ sendIntervalSeconds: 10 });
    for (let made = 0; made < 60; made += 1) world.push();
    await world.drain();
    const sent = world.sent();
    expect(sent.length).toBeGreaterThan(1);
    expect(sent[1]!.at - sent[0]!.at).toBe(10_000);
  });

  test('one notice longer than a message is cut with a mark, and its markup stays whole', async () => {
    const world = new World({ consoleOrigin: 'https://console.example' });
    // Twelve lines of 300 characters that each take four once escaped.
    world.push({ title: 'Order #5 <needs> attention', lines: Array.from({ length: 12 }, () => '<'.repeat(300)) });
    world.push({ title: 'Order #6' });
    await world.drain();
    const [long, next] = world.texts();
    expect(long!.length).toBeLessThanOrEqual(MAX_MESSAGE);
    expect(long!.length).toBeGreaterThan(MAX_MESSAGE - 10);
    expect(long).toContain('…');
    expect(long!.startsWith('⚠️') || long!.startsWith('🆕')).toBe(true);
    // No entity is cut in half, and the time still closes the notice.
    expect(long!.replace(/&lt;|&gt;|&amp;|&quot;/g, '')).not.toContain('&');
    expect(long).toMatch(/…\n🕒 2026-12-08 09:58 UTC$/);
    // The next notice was not squeezed in: it has its own message.
    expect(next).toContain('Order #6');
  });

  test('more than twelve lines, or a line over 300 characters, is cut to the contract and marked', async () => {
    const world = new World();
    world.push({ lines: [...Array.from({ length: 20 }, (_, index) => `Line ${index + 1}`), 'x'.repeat(400)] });
    world.push({ lines: ['y'.repeat(400), 'two\nlines   in one'] });
    await world.drain();
    const [first, second] = world.texts().join('\n\n').split('\n\n');
    expect(first).toContain('Line 12\n…\n🕒');
    expect(first).not.toContain('Line 13');
    expect(second).toContain(`${'y'.repeat(299)}…\ntwo lines in one\n🕒`);
  });
});

describe('several chats', () => {
  test('a stream is reported only when every chat has the notice, and no chat gets it twice', async () => {
    const world = new World({ chatIds: [OWNER, GROUP] });
    let down = true;
    world.telegramAnswer = (_method, body) =>
      down && body.chat_id === GROUP ? refusal(500, 'Internal Server Error') : undefined;
    world.push();
    world.push({ stream: 'money', kind: 'amount_changed', title: 'Top-up credited' });
    const first = await world.feed.round();
    expect(world.sent(OWNER)).toHaveLength(1);
    expect(world.sent(GROUP)).toHaveLength(0);
    expect(world.acks).toEqual([]);
    world.now = first.nextAt!;
    await world.feed.round();
    expect(world.acks).toEqual([]);
    down = false;
    await world.drain();
    // The owner's chat was not written to again while the group was behind.
    expect(world.sent(OWNER)).toHaveLength(1);
    expect(world.sent(GROUP)).toHaveLength(1);
    expect(world.texts(GROUP)[0]).toBe(world.texts(OWNER)[0]);
    expect(world.acks).toEqual([{ orders: 1, money: 1 }]);
  });

  test('a chat that blocked the bot is given up and does not stop the others; one log line an hour', async () => {
    const world = new World({ chatIds: [GROUP, OWNER] });
    let kicked = true;
    world.telegramAnswer = (_method, body) =>
      kicked && body.chat_id === GROUP ? refusal(403, 'Forbidden: bot was kicked from the supergroup chat') : undefined;
    const lines = (): string[] => world.logs.filter((line) => line.includes('cannot be reached'));
    world.push();
    await world.drain();
    expect(world.sent(OWNER)).toHaveLength(1);
    expect(world.acks).toEqual([{ orders: 1 }]);
    expect(world.tries(GROUP)).toHaveLength(1);
    expect(lines()).toHaveLength(1);

    // While the chat is left alone, its notices are passed over without a call.
    world.now += 10_000;
    world.push();
    await world.drain();
    expect(world.sent(OWNER)).toHaveLength(2);
    expect(world.tries(GROUP)).toHaveLength(1);
    expect(world.acked.orders).toBe(2);

    // After the pause it is tried again; the log stays at one line inside the hour.
    world.now += UNREACHABLE_PAUSE_MS;
    world.push();
    await world.drain();
    expect(world.tries(GROUP)).toHaveLength(2);
    expect(lines()).toHaveLength(1);
    expect(world.acked.orders).toBe(3);

    // A message in the chat shows the bot is back: the next notice is tried at once, and arrives.
    kicked = false;
    await world.say('good morning', { id: GROUP, type: 'supergroup' }, { id: OWNER, is_bot: false });
    world.push();
    await world.drain();
    expect(numbers(world.texts(GROUP))).toEqual([1004]);
    expect(numbers(world.texts(OWNER))).toEqual([1001, 1002, 1003, 1004]);
  });

  test('a chat that fails for a passing reason holds the stream, then its message is given up', async () => {
    const world = new World({ chatIds: [OWNER, GROUP] });
    let down = true;
    world.telegramAnswer = (_method, body) =>
      down && body.chat_id === GROUP ? refusal(502, 'Bad Gateway') : undefined;
    world.push();
    world.push();
    const start = world.now;
    await world.drain();
    // Five tries, each after a longer wait, and only then the stream moves.
    const tries = world.tries(GROUP);
    expect(tries).toHaveLength(MAX_TRIES);
    expect(tries.map((call) => call.at - start)).toEqual([0, 6000, 18_000, 42_000, 90_000]);
    expect(world.acks).toEqual([{ orders: 2 }]);
    expect(world.sent(OWNER)).toHaveLength(1);
    expect(world.logs.filter((line) => line.includes('failed too often'))).toHaveLength(1);

    // What comes after it is delivered as usual.
    down = false;
    world.push();
    await world.drain();
    expect(numbers(world.texts(GROUP))).toEqual([1003]);
    expect(world.acked.orders).toBe(3);
  });

  test('when Telegram says to slow down, that chat waits as long as asked and nothing is given up', async () => {
    const world = new World({ chatIds: [OWNER, GROUP] });
    let flood = 7;
    world.telegramAnswer = (_method, body) => {
      if (body.chat_id !== GROUP || flood === 0) return undefined;
      flood -= 1;
      return refusal(429, 'Too Many Requests: retry after 30', 30);
    };
    world.push();
    const first = await world.feed.round();
    expect(first.nextAt).toBe(world.now + 30_000);
    world.now += 10_000;
    await world.feed.round();
    expect(world.tries(GROUP)).toHaveLength(1);
    const start = world.now - 10_000;
    await world.drain();
    // More refusals than the give-up count: the notice still arrives, never sooner than Telegram allowed.
    const tries = world.tries(GROUP);
    expect(tries).toHaveLength(8);
    for (let index = 1; index < tries.length; index += 1) {
      expect(tries[index]!.at - tries[index - 1]!.at).toBeGreaterThanOrEqual(30_000);
    }
    expect(tries[0]!.at).toBe(start);
    expect(world.sent(GROUP)).toHaveLength(1);
    expect(world.sent(OWNER)).toHaveLength(1);
    expect(world.acks).toEqual([{ orders: 1 }]);
  });

  test('a message Telegram will never accept is sent again one notice at a time, and only the bad one is lost', async () => {
    const world = new World();
    world.telegramAnswer = (_method, body) =>
      String(body.text).includes('BAD') ? refusal(400, "Bad Request: can't parse entities") : undefined;
    world.push();
    world.push({ title: 'BAD order #1002' });
    world.push();
    await world.drain();
    expect(numbers(world.texts())).toEqual([1001, 1003]);
    expect(world.acked.orders).toBe(3);
    expect(world.logs.filter((line) => line.includes('will not accept a notice'))).toHaveLength(1);
  });
});

describe('chats with kinds of their own', () => {
  /** The amounts go to the group; everything else, also a kind added later, to the owner. */
  const split = [
    { id: GROUP, kinds: ['amount_changed'], later: false },
    { id: OWNER, kinds: ['order_new', 'order_completed', 'order_attention'], later: true },
  ] as const;

  test('each chat gets the notices of its kinds and no other, and the feed is reported to the end', async () => {
    const world = new World({ chats: split });
    world.push();
    world.push({ stream: 'money', kind: 'amount_changed', title: 'Top-up credited' });
    world.push({ kind: 'order_completed', title: 'Order #1001 completed' });
    world.push({ kind: 'amount_changed', title: 'Order refund' });
    world.push({ kind: 'ticket_opened', title: 'Later kind' });
    world.push({ stream: 'money', kind: 'amount_changed', title: 'Balance adjusted' });
    await world.drain();

    expect(world.sent(GROUP)).toHaveLength(1);
    const amounts = world.texts(GROUP)[0]!;
    // Oldest first as the feed gave them: the stream of the orders was read before the one of the money.
    expect([...amounts.matchAll(/<b>([^<]+)<\/b>/g)].map((match) => match[1])).toEqual([
      'Top-up credited',
      'Order refund',
      'Balance adjusted',
    ]);
    expect(amounts).not.toContain('New order');
    expect(amounts).not.toContain('completed');
    expect(amounts).not.toContain('Later kind');

    expect(world.sent(OWNER)).toHaveLength(1);
    const rest = world.texts(OWNER)[0]!;
    expect([...rest.matchAll(/<b>([^<]+)<\/b>/g)].map((match) => match[1])).toEqual([
      'New order #1001',
      'Order #1001 completed',
      'Later kind',
    ]);
    expect(rest).not.toContain('Top-up');
    expect(rest).not.toContain('refund');
    expect(rest).not.toContain('Balance');

    expect(world.acked).toEqual({ orders: 4, money: 2 });
  });

  test('a chat is not written to for a notice of another chat, and the feed moves on', async () => {
    const world = new World({ chats: split });
    for (let made = 0; made < 250; made += 1) world.push();
    await world.drain();
    expect(world.tries(GROUP)).toHaveLength(0);
    expect(numbers(world.texts(OWNER))).toHaveLength(250);
    expect(world.acked.orders).toBe(250);
  });

  test('a chat that is behind holds the stream; the other chat gets nothing twice', async () => {
    const world = new World({ chats: split });
    let down = true;
    world.telegramAnswer = (_method, body) =>
      down && body.chat_id === GROUP ? refusal(500, 'Internal Server Error') : undefined;
    world.push();
    world.push({ kind: 'amount_changed', title: 'Top-up credited' });
    world.push({ kind: 'order_completed', title: 'Order #1001 completed' });
    const first = await world.feed.round();
    expect(world.sent(OWNER)).toHaveLength(1);
    expect(world.sent(GROUP)).toHaveLength(0);
    // Nothing is reported while the amount waits for its group.
    expect(world.acks).toEqual([]);
    world.now = first.nextAt!;
    down = false;
    await world.drain();
    expect(world.sent(OWNER)).toHaveLength(1);
    expect(world.texts(GROUP)).toHaveLength(1);
    expect(world.texts(GROUP)[0]).toContain('Top-up credited');
    expect(world.acked.orders).toBe(3);
  });

  test('a chat that cannot be reached loses its own kinds only', async () => {
    const world = new World({ chats: split });
    world.telegramAnswer = (_method, body) =>
      body.chat_id === GROUP ? refusal(403, 'Forbidden: bot was kicked from the group chat') : undefined;
    world.push();
    world.push({ kind: 'amount_changed', title: 'Top-up credited' });
    world.push({ kind: 'order_attention', title: 'Order #1002 needs attention' });
    await world.drain();
    expect(world.tries(GROUP)).toHaveLength(1);
    expect(world.sent(GROUP)).toHaveLength(0);
    expect(world.texts(OWNER).join('\n')).toContain('needs attention');
    // The amounts are not sent to the other chat in its place.
    expect(world.texts(OWNER).join('\n')).not.toContain('Top-up');
    expect(world.acked.orders).toBe(3);
  });

  test('a kind no chat gets is acknowledged without being sent', async () => {
    const world = new World({
      chats: [
        { id: GROUP, kinds: ['amount_changed'], later: false },
        { id: OWNER, kinds: ['order_attention'], later: false },
      ],
    });
    world.push();
    world.push({ kind: 'ticket_opened', title: 'Later kind' });
    await world.drain();
    expect(world.telegram).toEqual([]);
    expect(world.acked.orders).toBe(2);
  });
});

describe('what is sent', () => {
  test('a kind that is switched off is acknowledged without being sent', async () => {
    const world = new World({ kinds: ['order_attention', 'amount_changed'] });
    world.push();
    world.push({ kind: 'order_attention', title: 'Order #1 needs attention' });
    world.push({ kind: 'order_completed', title: 'Order #2 completed' });
    world.push({ kind: 'amount_changed', title: 'Balance changed' });
    // With a list of kinds, a kind that is not on it stays off, also one of a newer backend.
    world.push({ kind: 'ticket_opened', title: 'Later kind' });
    await world.drain();
    expect(world.sent()).toHaveLength(1);
    const text = world.texts()[0]!;
    expect(text).toContain('Order #1 needs attention');
    expect(text).toContain('Balance changed');
    expect(text).not.toContain('New order');
    expect(text).not.toContain('completed');
    expect(text).not.toContain('Later kind');
    expect(world.acked.orders).toBe(5);
  });

  test('when every waiting notice is switched off, the feed still moves on', async () => {
    const world = new World({ kinds: ['order_attention'] });
    for (let made = 0; made < 250; made += 1) world.push();
    await world.drain();
    expect(world.sent()).toHaveLength(0);
    expect(world.acked.orders).toBe(250);
  });

  test('a link is shown only for a plain path of the console, and only when the console is configured', async () => {
    const button = async (link: string | null, consoleOrigin?: string): Promise<string | undefined> => {
      const world = new World(consoleOrigin === undefined ? {} : { consoleOrigin });
      world.push({ link });
      await world.drain();
      expect(world.sent()).toHaveLength(1);
      expect(world.texts()[0]).not.toContain('href');
      return world.buttons()[0]?.url;
    };
    const origin = 'https://console.example:8443';
    expect(await button('/orders?order=1042', origin)).toBe('https://console.example:8443/orders?order=1042');
    expect(await button('/orders?order=1042')).toBeUndefined();
    expect(await button(null, origin)).toBeUndefined();
    for (const link of [
      '//evil.example/x',
      'https://evil.example/x',
      'javascript:alert(1)',
      '/a b',
      '/a"b',
      '/a<b',
      '\\\\evil.example',
      'orders',
      '/@evil.example',
      '',
    ]) {
      expect(await button(link, origin)).toBeUndefined();
    }
  });

  test('in a message of several notices each link stands in the text of its own notice', async () => {
    const world = new World({ consoleOrigin: 'https://console.example' });
    world.push({ link: '/orders?order=1&tab=events' });
    world.push({ link: 'https://evil.example/' });
    world.push({ link: '/finance/payments' });
    await world.drain();
    expect(world.sent()).toHaveLength(1);
    const parts = world.texts()[0]!.split('\n\n');
    expect(parts[0]).toEndWith(
      '<a href="https://console.example/orders?order=1&amp;tab=events">Open in the console</a>',
    );
    expect(parts[1]).not.toContain('href');
    expect(parts[1]).not.toContain('evil');
    expect(parts[2]).toEndWith('<a href="https://console.example/finance/payments">Open in the console</a>');
    expect(world.buttons()).toEqual([]);
    expect(world.sent()[0]?.body.link_preview_options).toEqual({ is_disabled: true });
  });

  test('a notice that cannot be read is passed over and the rest goes on', async () => {
    const world = new World();
    world.push();
    world.push({ title: '' });
    world.push({ kind: 'Not A Kind' });
    world.push({ lines: 'not a list' });
    world.push();
    await world.drain();
    expect(numbers(world.texts())).toEqual([1001, 1005]);
    expect(world.acked.orders).toBe(5);
    expect(world.logs.filter((line) => line.includes('could not be read'))).toHaveLength(3);
  });
});

describe('the backend', () => {
  test('a request signed with another key is refused, and nothing is sent', async () => {
    const world = new World({ key: 'x'.repeat(48) });
    world.push();
    const error = await world.feed.round().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).code).toBe('UNAUTHORIZED');
    expect(world.backendCalls).toEqual([]);
    expect(world.sent()).toEqual([]);
    expect(world.feed.status().backendReachable).toBe(false);
  });

  test('a request older than a minute is refused: the time is part of the signature', async () => {
    const world = new World();
    world.push();
    // The bot's clock is two minutes behind the backend's.
    world.clockSkewMs = -120_000;
    const error = await world.feed.round().catch((caught: unknown) => caught);
    expect((error as BackendError).code).toBe('UNAUTHORIZED');
    expect(world.sent()).toEqual([]);
    world.clockSkewMs = 0;
    await world.drain();
    expect(world.sent()).toHaveLength(1);
  });

  test('no answer, or an answer that is not a feed, fails the round and loses nothing', async () => {
    const world = new World();
    world.push();
    world.failBackend = 'unreachable';
    expect(((await world.feed.round().catch((caught: unknown) => caught)) as BackendError).code).toBe('UNREACHABLE');
    expect(world.feed.status().backendReachable).toBe(false);
    world.failBackend = undefined;
    world.rawFeed = { rows: [] };
    expect(((await world.feed.round().catch((caught: unknown) => caught)) as BackendError).code).toBe('BAD_ANSWER');
    // A notice without its place cannot be passed over: the round fails instead of breaking the order.
    world.rawFeed = { notices: [{ stream: 'orders', title: 'no position' }] };
    expect(((await world.feed.round().catch((caught: unknown) => caught)) as BackendError).code).toBe('BAD_ANSWER');
    world.rawFeed = { notices: [{ stream: 'Orders!', position: 1 }] };
    expect(((await world.feed.round().catch((caught: unknown) => caught)) as BackendError).code).toBe('BAD_ANSWER');
    expect(world.sent()).toEqual([]);
    world.rawFeed = undefined;
    await world.drain();
    expect(world.sent()).toHaveLength(1);
    expect(world.feed.status().backendReachable).toBe(true);
  });

  test('a report that did not arrive is made again, and the notice is not sent twice', async () => {
    const world = new World();
    world.push();
    world.loseAcks = 1;
    expect(((await world.feed.round().catch((caught: unknown) => caught)) as BackendError).code).toBe('UNAVAILABLE');
    expect(world.sent()).toHaveLength(1);
    world.now += 3000;
    await world.drain();
    expect(world.sent()).toHaveLength(1);
    expect(world.acks).toEqual([{ orders: 1 }]);
  });
});

describe('the loop and the log', () => {
  test('the feed runs by itself: it reads, sends, reports, and stops when asked', async () => {
    const world = new World({ chatIds: [OWNER, GROUP] });
    for (let made = 0; made < 60; made += 1) world.push();
    world.feed.start();
    for (let spins = 0; spins < 2000 && world.acked.orders !== 60; spins += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await world.feed.stop();
    expect(world.acked.orders).toBe(60);
    expect(numbers(world.texts(GROUP))).toEqual(Array.from({ length: 60 }, (_, index) => 1001 + index));
    // It never waits longer than the usual pause, and comes back sooner only for a chat that waits.
    expect(Math.max(...world.waits)).toBeLessThanOrEqual(3000);
    expect(Math.min(...world.waits)).toBeGreaterThanOrEqual(200);
  });

  test('the log holds no text of a notice, no amount, no name and no chat id', async () => {
    const world = new World({ chatIds: [OWNER, GROUP, STRANGER], consoleOrigin: 'https://console.example' });
    world.telegramAnswer = (_method, body) => {
      if (body.chat_id === GROUP) return refusal(403, 'Forbidden: bot was blocked by the user');
      if (body.chat_id === STRANGER) return refusal(500, 'Internal Server Error');
      return undefined;
    };
    world.push();
    world.push({ title: '' });
    await world.drain();
    await world.say('/status');
    await world.say('secret words', { id: STRANGER, type: 'private' });
    const log = world.logs.join('\n');
    expect(world.logs.length).toBeGreaterThan(5);
    for (const secret of [
      String(OWNER),
      String(Math.abs(GROUP)),
      String(STRANGER),
      'Zain',
      '12.00',
      'New order',
      'iPhone',
      'secret words',
      '/orders?order',
    ]) {
      expect(log).not.toContain(secret);
    }
    // A chat is named by a short tag made with the installation's salt.
    expect(log).toMatch(/"chat":"[0-9a-f]{10}"/);
  });
});
