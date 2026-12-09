import { describe, expect, test } from 'bun:test';
import { TelegramApi, createLogger } from '@gsm-bots/shared';
import { BackendClient } from '../src/backend/client';
import { noticeSchema } from '../src/backend/schemas';
import { NoticeFeed, renderNotice } from '../src/notices';
import { BOT_TOKEN, IMEI, IMEI_2, LINK_TOKEN, SERVICE_KEY, USER, World } from './harness';

describe('who the bot serves', () => {
  test('a person who is not connected is shown how to connect, and nothing of any account', async () => {
    const world = new World();
    await world.say('/start');
    expect(world.last()).toContain('Connect your account');
    expect(world.buttons()[0]).toMatchObject({ url: 'https://shop.example/en/account/telegram' });
    await world.say('/balance');
    expect(world.last()).toContain('Connect your account');
    await world.pressData('o:501');
    expect(world.last()).toContain('Connect your account');
  });

  test('groups, channels, other bots and chats of somebody else get no answer', async () => {
    const world = new World();
    world.linked.add(USER);
    await world.say('/balance', USER, { id: -100123, type: 'supergroup' });
    await world.say('/balance', USER, { id: 2002, type: 'private' });
    world.bot.handle({
      update_id: 90,
      message: {
        message_id: 1,
        from: { id: USER, is_bot: true },
        chat: { id: USER, type: 'private' },
        date: 1,
        text: '/balance',
      },
    });
    world.bot.handle({
      update_id: 91,
      callback_query: {
        id: 'x',
        from: { id: USER, is_bot: false },
        message: { message_id: 1, chat: { id: -5, type: 'group' } },
        data: 'b',
      },
    });
    await world.bot.idle();
    expect(world.texts()).toEqual([]);
    expect(world.backendCalls).toEqual([]);
  });

  test('a command addressed to another bot is not a command', async () => {
    const world = new World();
    world.linked.add(USER);
    await world.say('/balance@other_bot');
    expect(world.last()).toContain('did not understand');
    await world.say('/balance@Shop_Bot');
    expect(world.last()).toContain('Available');
  });
});

describe('connecting', () => {
  test('a connect link ties the chat to the account; names are escaped', async () => {
    const world = new World();
    await world.say(`/start ${LINK_TOKEN}`);
    expect(world.last()).toContain('Connected');
    expect(world.last()).toContain('Sam &lt;Store&gt;');
    expect(world.backendCalls[0]).toMatchObject({
      path: '/bot/v1/links',
      body: { token: LINK_TOKEN, telegramUserId: USER, chatId: USER },
    });
    await world.say('/menu');
    expect(world.last()).toContain('25.00 USD');
  });

  test('a code of the wrong shape never reaches the backend, and guesses run out', async () => {
    const world = new World({ linkAttemptsPerHour: 3 });
    await world.say('/start short');
    await world.say('/start ../../etc/passwd');
    expect(world.backendCalls).toEqual([]);
    expect(world.last()).toContain('no longer valid');
    await world.say(`/start ${'X'.repeat(43)}`);
    expect(world.backendCalls).toHaveLength(1);
    await world.say(`/start ${LINK_TOKEN}`);
    expect(world.last()).toContain('Too many connect attempts');
    expect(world.linked.has(USER)).toBe(false);
  });

  test('a chat connected to another account moves only after the person confirms, and Keep changes nothing', async () => {
    const world = new World();
    world.linked.add(USER);
    world.linkedElsewhere = true;
    const claims = () => world.backendCalls.filter((call) => call.path === '/bot/v1/links');
    await world.say(`/start ${LINK_TOKEN}`);
    // The question names both accounts, escaped; nothing is moved yet.
    expect(world.last()).toContain('Old &lt;Shop&gt;');
    expect(world.last()).toContain('Sam &lt;Store&gt;');
    expect(claims()).toHaveLength(1);
    expect(claims()[0]!.body).not.toHaveProperty('replace');
    await world.press('Keep');
    expect(claims()).toHaveLength(1);
    expect(world.linkedElsewhere).toBe(true);
    // The question of a kept link cannot be answered later.
    await world.pressData('lm');
    expect(claims()).toHaveLength(1);
    // Asked again, Move sends the same code with replace: true.
    await world.say(`/start ${LINK_TOKEN}`);
    await world.press('Move');
    expect(claims()).toHaveLength(3);
    expect(claims()[2]!.body).toMatchObject({ token: LINK_TOKEN, telegramUserId: USER, chatId: USER, replace: true });
    expect(world.last()).toContain('Connected');
    // Another person cannot answer this person's question.
    world.linkedElsewhere = true;
    await world.say(`/start ${LINK_TOKEN}`);
    await world.pressData('lm', USER + 1);
    expect(claims()).toHaveLength(4);
  });

  test('disconnecting asks first, then cuts the access', async () => {
    const world = new World();
    world.linked.add(USER);
    await world.say('/unlink');
    expect(world.last()).toContain('Disconnect this chat');
    expect(world.linked.has(USER)).toBe(true);
    await world.press('Yes, disconnect');
    expect(world.linked.has(USER)).toBe(false);
    await world.say('/orders');
    expect(world.last()).toContain('Connect your account');
  });
});

describe('ordering', () => {
  const toSummary = async (world: World, imei = IMEI): Promise<void> => {
    world.linked.add(USER);
    await world.say('/order');
    await world.press('Apple');
    await world.press('iPhone');
    expect(world.last()).toContain('iPhone &lt;Unlock&gt; &amp; Check');
    await world.press('Order this service');
    expect(world.last()).toContain('Step 1 of 2');
    await world.say(imei);
    expect(world.last()).toContain('Step 2 of 2');
    await world.press('iPhone 15 Pro');
    expect(world.last()).toContain('Check your order');
  };

  test('browse, fill the form, confirm: one order, charged once, with an idempotency key', async () => {
    const world = new World();
    await toSummary(world);
    expect(world.last()).toContain('Total: <b>10.00 USD</b>');
    expect(world.placements()).toHaveLength(0);
    await world.press('Confirm order');
    expect(world.last()).toContain('Order #501 placed');
    const [placement] = world.placements();
    expect(placement?.body).toEqual({ serviceId: 7, inputs: { imei: IMEI, model: 'iPhone 15 Pro' } });
    expect(placement?.idempotencyKey).toMatch(new RegExp(`^tg-${USER}-[0-9a-f]{32}$`));
  });

  test('pressing Confirm twice, or replaying its data later, places nothing more', async () => {
    const world = new World();
    await toSummary(world);
    const confirm = world.buttonData('Confirm order')!;
    // Two presses arrive before the first is handled.
    const press = (id: number): void =>
      world.bot.handle({
        update_id: 700 + id,
        callback_query: {
          id: `c${id}`,
          from: { id: USER, is_bot: false },
          message: { message_id: 1, chat: { id: USER, type: 'private' } },
          data: confirm,
        },
      });
    press(1);
    press(2);
    await world.bot.idle();
    await world.pressData(confirm);
    expect(world.placements()).toHaveLength(1);
    expect(world.placed.size).toBe(1);
  });

  test('a lost answer keeps the same key, so Try again cannot charge twice', async () => {
    const world = new World();
    await toSummary(world);
    world.failPlacement = 'unreachable';
    await world.press('Confirm order');
    expect(world.last()).toContain('could not confirm');
    await world.press('Try again');
    expect(world.last()).toContain('Order #501 placed');
    const keys = world.placements().map((call) => call.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(world.placed.size).toBe(1);
  });

  test('a changed price is shown before anything is charged, and confirming it uses a new key', async () => {
    const world = new World();
    await toSummary(world);
    world.failPlacement = 'price';
    await world.press('Confirm order');
    expect(world.last()).toContain('changed from 10.00 USD to 12.50 USD');
    expect(world.last()).toContain('Total: <b>12.50 USD</b>');
    expect(world.placed.size).toBe(0);
    await world.press('Confirm order');
    const keys = world.placements().map((call) => call.idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
    expect(world.placed.size).toBe(1);
  });

  test('the Confirm of a summary that a newer one replaced does nothing: an order is placed only at the price on its own summary', async () => {
    const world = new World();
    await toSummary(world);
    const old = world.buttonData('Confirm order');
    expect(old).toBeDefined();
    world.failPlacement = 'price';
    // The first press meets the new price: a new summary with the new total is posted below the old one.
    await world.press('Confirm order');
    expect(world.last()).toContain('Total: <b>12.50 USD</b>');
    const fresh = world.buttonData('Confirm order');
    expect(fresh).not.toBe(old);
    // A second tap of the old summary (queued, or pressed later) must not confirm the new price.
    const placementsBefore = world.placements().length;
    await world.pressData(old!);
    expect(world.placements()).toHaveLength(placementsBefore);
    expect(world.placed.size).toBe(0);
    // The new summary's own Confirm places the order.
    await world.pressData(fresh!);
    expect(world.placed.size).toBe(1);
  });

  test('too little balance places nothing and points to the shop', async () => {
    const world = new World();
    await toSummary(world);
    world.failPlacement = 'funds';
    await world.press('Confirm order');
    expect(world.last()).toContain('does not cover this order');
    expect(world.buttons()[0]?.url).toBe('https://shop.example/en/account/wallet');
    expect(world.placed.size).toBe(0);
  });

  test('a field the backend refuses is asked again with its reason', async () => {
    const world = new World();
    await toSummary(world);
    world.failPlacement = 'validation';
    await world.press('Confirm order');
    expect(world.last()).toContain('This IMEI is blacklisted.');
    expect(world.last()).toContain('Step 1 of 2');
  });

  test('a wrong IMEI is caught in the chat; several IMEIs become one order each', async () => {
    const world = new World();
    world.linked.add(USER);
    await world.pressData('buy:7');
    await world.say('123456789012345');
    expect(world.last()).toContain('not a valid IMEI');
    await world.say(`${IMEI}\n${IMEI_2}`);
    await world.press('Skip');
    expect(world.last()).toContain('2 IMEIs, one order each');
    expect(world.last()).toContain('Total: <b>20.00 USD</b>');
    await world.press('Confirm order');
    expect(world.last()).toContain('2 orders placed');
    expect(world.placements()[0]?.body).toEqual({ serviceId: 7, inputs: {}, imeis: [IMEI, IMEI_2] });
  });

  test('typing narrows a long option list', async () => {
    const world = new World();
    world.linked.add(USER);
    await world.pressData('buy:7');
    await world.say(IMEI);
    await world.say('pro');
    expect(world.last()).toContain('Check your order');
    expect(world.last()).toContain('iPhone 15 Pro');
  });

  test('buttons of another form, forged data and an expired form do nothing', async () => {
    const world = new World();
    await toSummary(world);
    await world.pressData('ok:deadbeef');
    await world.pressData('ok:not-a-draft');
    await world.pressData("ok:a1b2c3d4'; DROP TABLE orders;--");
    expect(world.placements()).toHaveLength(0);
    const confirm = world.buttonData('Confirm order')!;
    world.now += 16 * 60_000;
    await world.pressData(confirm);
    expect(world.placements()).toHaveLength(0);
  });

  test('a retail account orders too: tax in the total, what Confirm accepts written out, one order at a time', async () => {
    const world = new World();
    world.linked.add(USER);
    world.retail = true;
    await world.pressData('buy:7');
    // Several IMEIs at once are for the ranks that order from a price list: the hint does not offer them here.
    expect(world.last()).not.toContain('several devices');
    expect(world.last()).toContain('Dial *#06#');
    await world.say(`${IMEI}\n${IMEI_2}`);
    expect(world.last()).toContain('Step 1 of 2');
    await world.say(IMEI);
    await world.press('Skip');
    expect(world.last()).toContain('Subtotal: 10.00 USD');
    expect(world.last()).toContain('Tax: 2.00 USD');
    expect(world.last()).toContain('Total: <b>12.00 USD</b>');
    expect(world.last()).toContain('By pressing Confirm you declare');
    expect(world.last()).toContain('I have read and accept the Terms of service.');
    expect(world.last()).toContain('I lose my right to withdraw');
    // The legal page of the shop is one press away; a page on another site gets no button.
    const urls = world.buttons().map((button) => button.url);
    expect(urls).toContain('https://shop.example/en/pages/terms');
    expect(urls.filter((url) => url?.includes('evil'))).toEqual([]);
    await world.press('Confirm order');
    expect(world.last()).toContain('Order #501 placed');
    expect(world.placements()[0]?.body).toEqual({ serviceId: 7, inputs: { imei: IMEI }, quoteId: 'q1', consent: true });
  });

  test('a prepared checkout that ran out gives a fresh summary, and nothing is charged for the old one', async () => {
    const world = new World();
    world.linked.add(USER);
    world.retail = true;
    await world.pressData('buy:7');
    await world.say(IMEI);
    await world.press('Skip');
    world.expireQuote = true;
    await world.press('Confirm order');
    expect(world.last()).toContain('This summary expired');
    expect(world.placed.size).toBe(0);
    await world.press('Confirm order');
    const [first, second] = world.placements();
    expect((second?.body as { quoteId: string }).quoteId).toBe('q2');
    expect(first?.idempotencyKey).not.toBe(second?.idempotencyKey);
    expect(world.placed.size).toBe(1);
  });

  test('a balance that does not cover the total gets no Confirm button, and a forged press places nothing', async () => {
    const world = new World();
    world.linked.add(USER);
    world.available = '5.0000';
    await world.pressData('buy:7');
    await world.say(IMEI);
    // The Skip button carries the id of this form; a Confirm for it can be forged from it.
    const form = /^sk:([0-9a-f]{8}):/.exec(world.buttonData('Skip') ?? '')?.[1];
    await world.press('Skip');
    expect(world.last()).toContain('does not cover this order');
    expect(world.buttonData('Confirm')).toBeUndefined();
    // A forged Confirm needs the nonce of the summary too, which no button on screen carries: it is a stale button.
    await world.pressData(`ok:${form}:${'0'.repeat(32)}`);
    expect(world.placements()).toHaveLength(0);
  });

  test('an answer the backend refuses while pricing is asked again before any summary', async () => {
    const world = new World();
    world.linked.add(USER);
    world.failQuote = true;
    await world.pressData('buy:7');
    await world.say(IMEI);
    await world.press('Skip');
    expect(world.last()).toContain('This IMEI is not accepted.');
    expect(world.last()).toContain('Step 1 of 2');
    expect(world.placements()).toHaveLength(0);
  });

  test('an account that may not order here gets its balance and links to the shop, never a form', async () => {
    const world = new World();
    world.linked.add(USER);
    world.canOrder = false;
    await world.say('/menu');
    expect(world.last()).toContain('Your account orders in the shop');
    expect(world.last()).toContain('25.00 USD');
    expect(world.buttons().map((button) => button.url)).toContain('https://shop.example/en/services');
    await world.pressData('buy:7');
    expect(world.last()).toContain('ordered in the shop');
    expect(world.buttons()[0]?.url).toBe('https://shop.example/en/services/iphone-unlock');
    await world.say(IMEI);
    expect(world.placements()).toHaveLength(0);
  });

  test('orders an hour and messages a minute are limited per person', async () => {
    const world = new World({ ordersPerHour: 1 });
    await toSummary(world);
    await world.press('Confirm order');
    await toSummary(world, IMEI_2);
    await world.press('Confirm order');
    expect(world.placements()).toHaveLength(1);

    const flood = new World({ userBurst: 3 });
    flood.linked.add(USER);
    for (let sent = 0; sent < 10; sent += 1) await flood.say('/balance');
    // The note of the limit is sent beside the queue, so it is given a moment to leave.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(flood.backendCalls).toHaveLength(3);
    expect(flood.texts().filter((text) => text.includes('too fast'))).toHaveLength(1);
  });
});

describe('reading', () => {
  test('an IMEI or an order number finds the order and shows its result, escaped', async () => {
    const world = new World();
    world.linked.add(USER);
    await world.pressData('buy:7');
    await world.say(IMEI);
    await world.press('Skip');
    await world.press('Confirm order');
    await world.say(IMEI);
    expect(world.last()).toContain('Order #501');
    expect(world.last()).toContain('<pre>UNLOCK &lt;CODE&gt; 12345678</pre>');
    await world.say('#501');
    expect(world.last()).toContain('Order #501');
    await world.say('999999');
    expect(world.last()).toContain('No orders found.');
  });
});

describe('notices', () => {
  const order = {
    id: 9,
    status: 'completed',
    service: { id: 7, name: 'Svc', type: 'imei' },
    imei: IMEI,
    quantity: 1,
    inputs: {},
    unitPrice: '1.0000',
    totalPrice: '1.0000',
    currency: 'USD',
    source: 'portal',
    createdAt: '2026-12-08T10:00:00.000Z',
    completedAt: '2026-12-08T11:00:00.000Z',
    result: { code: '<b>CODE</b>', comment: null, fileId: null },
    answers: [],
    events: [],
    canCancel: false,
    cancelUntil: null,
  };
  const inbox = (position: number, extra: Record<string, unknown> = {}) => ({
    stream: 'inbox',
    position,
    telegramUserId: USER,
    chatId: USER,
    title: 'Price update',
    body: 'A: 1 → 2',
    link: null,
    order: null,
    ...extra,
  });
  const orders = (position: number, extra: Record<string, unknown> = {}) => ({
    ...inbox(position),
    stream: 'orders',
    title: null,
    body: null,
    order,
    ...extra,
  });

  /** A feed over a fake backend that offers `offered`, and a fake Telegram that fails as `telegram` says. */
  const feedOf = (
    offered: unknown[],
    telegram: (body: Record<string, unknown>) => Response | undefined = () => undefined,
  ) => {
    const sent: Array<Record<string, unknown>> = [];
    const acks: unknown[] = [];
    const unreachable: string[] = [];
    const logger = createLogger({ level: 'error', sink: () => undefined });
    const api = new TelegramApi({
      token: BOT_TOKEN,
      logger,
      sendsPerSecond: 10_000,
      fetch: ((_url: string, init: RequestInit) => {
        const body = JSON.parse(init.body as string) as Record<string, unknown>;
        const refused = telegram(body);
        if (refused) return Promise.resolve(refused);
        sent.push(body);
        return Promise.resolve(Response.json({ ok: true, result: { message_id: 1 } }));
      }) as unknown as typeof fetch,
    });
    const backend = new BackendClient({
      origin: 'http://api.internal',
      keyId: 'user-bot',
      key: SERVICE_KEY,
      timeoutMs: 1000,
      logger,
      fetch: ((url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === '/bot/v1/notices/ack') {
          acks.push(JSON.parse(init.body as string));
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        if (path.endsWith('/reachable')) {
          unreachable.push(path);
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        return Promise.resolve(Response.json({ notices: offered }));
      }) as unknown as typeof fetch,
    });
    const feed = new NoticeFeed({
      api,
      backend,
      shopOrigin: 'https://shop.example',
      pollSeconds: 1,
      protectResults: true,
      logger,
    });
    return { feed, sent, acks, unreachable };
  };

  test('a round sends what waits, in order, and reports how far each stream got', async () => {
    const blocked = (body: Record<string, unknown>): Response | undefined =>
      body.chat_id === 3003
        ? Response.json(
            { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' },
            { status: 403 },
          )
        : undefined;
    const { feed, sent, acks, unreachable } = feedOf(
      [
        inbox(11, { link: '/en/services' }),
        inbox(12, { telegramUserId: 3003, chatId: 3003 }),
        // Not a private chat of its person, and an order notice without its order: passed over, never sent.
        inbox(13, { chatId: -100500 }),
        orders(40),
        orders(41, { order: null }),
      ],
      blocked,
    );
    expect(await feed.round()).toBe(5);
    expect(acks).toEqual([{ inbox: 13, orders: 41 }]);
    expect(unreachable).toEqual(['/bot/v1/users/3003/reachable']);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ chat_id: USER });
    expect(sent[0]).not.toHaveProperty('protect_content');
    expect(String(sent[1]!.text)).toContain('<pre>&lt;b&gt;CODE&lt;/b&gt;</pre>');
    expect(sent[1]).toMatchObject({ protect_content: true });
  });

  test('a passing failure stops its stream there, and a notice that keeps failing is given up', async () => {
    const down = (body: Record<string, unknown>): Response | undefined =>
      String(body.text).includes('Second')
        ? Response.json({ ok: false, error_code: 500, description: 'Internal Server Error' }, { status: 500 })
        : undefined;
    const { feed, sent, acks } = feedOf([inbox(1), inbox(2, { title: 'Second' }), inbox(3), orders(7)], down);
    await feed.round();
    // The inbox stops before 2; 3 is not sent ahead of it; the orders stream is not held back.
    expect(acks).toEqual([{ inbox: 1, orders: 7 }]);
    expect(sent).toHaveLength(2);
    for (let round = 0; round < 4; round += 1) await feed.round();
    expect(acks.at(-1)).toMatchObject({ inbox: 3 });
  });

  test('a rejected order shows its reason, never as a result', async () => {
    const rejected = {
      ...order,
      status: 'rejected',
      completedAt: null,
      result: { code: null, comment: null, fileId: null },
      events: [{ type: 'rejected', message: 'IMEI <not> found' }],
    };
    const { feed, sent } = feedOf([orders(1, { order: rejected })]);
    await feed.round();
    expect(String(sent[0]!.text)).toContain('IMEI &lt;not&gt; found');
    expect(sent[0]).not.toHaveProperty('protect_content');
  });

  test('a link of a notice is used only when it is a plain path of the shop', () => {
    const url = (link: string | null): string | undefined => {
      const rendered = renderNotice(noticeSchema.parse(inbox(1, { link })), 'https://shop.example');
      return (rendered?.keyboard?.[0]?.[0] as { url?: string } | undefined)?.url;
    };
    // The backend writes site paths without the language folder; the bot adds it once.
    expect(url('/account/orders')).toBe('https://shop.example/en/account/orders');
    expect(url('/en/account/orders')).toBe('https://shop.example/en/account/orders');
    expect(url('//evil.example/x')).toBeUndefined();
    expect(url('https://evil.example')).toBeUndefined();
    expect(url('/a b')).toBeUndefined();
    expect(url(null)).toBeUndefined();
  });
});

describe('what a person sees', () => {
  test('every message keeps its lines: no source indentation, no run of spaces, no line that starts or ends with a space', async () => {
    const world = new World();
    await world.say('/start');
    await world.say(`/start ${LINK_TOKEN}`);
    for (const command of ['/menu', '/help', '/balance', '/orders', '/order', '/find iphone', '/unlink'])
      await world.say(command);
    await world.press('No');
    await world.pressData('s:7');
    await world.pressData('buy:7');
    await world.say('123');
    await world.say(IMEI);
    await world.press('Skip');
    await world.press('Confirm order');
    await world.say('#501');
    const texts = world.texts();
    expect(texts.length).toBeGreaterThan(14);
    for (const text of texts) {
      expect(text).not.toMatch(/ {2}|^ | $|\n | \n|\n{3}/);
    }
    // The lines themselves: the menu, the summary and the placed order are several lines, in this order.
    const menu = texts.find((text) => text.includes('What would you like to do?'))!;
    expect(menu.split('\n')).toEqual([
      '<b>Sam &lt;Store&gt;</b>',
      'Balance: <b>25.00 USD</b>',
      '',
      'What would you like to do?',
    ]);
    const summary = texts.find((text) => text.includes('Check your order'))!;
    expect(summary.split('\n').slice(0, 3)).toEqual([
      '<b>Check your order</b>',
      'Service: <b>iPhone &lt;Unlock&gt; &amp; Check</b>',
      `IMEI: <code>${IMEI}</code>`,
    ]);
    expect(summary).toContain('\n\nTotal: <b>10.00 USD</b>\nYour balance: 25.00 USD\n\n');
    const placed = texts.find((text) => text.includes('Order #501 placed'))!;
    expect(placed.split('\n')).toEqual([
      '✅ <b>Order #501 placed.</b>',
      'iPhone &lt;Unlock&gt; &amp; Check',
      'Charged: 10.00 USD',
      '',
      'You will get a message here when it is done.',
    ]);
    const order = texts.at(-1)!;
    expect(order).toContain('\n\n<b>Result</b>\n<pre>UNLOCK &lt;CODE&gt; 12345678</pre>');
  });
});
