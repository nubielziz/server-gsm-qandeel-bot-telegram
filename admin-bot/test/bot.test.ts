import { describe, expect, test } from 'bun:test';
import { GROUP, OWNER, STRANGER, World } from './harness';

const DAY = 24 * 3600_000;
const group = { id: GROUP, type: 'supergroup' };
const strange = { id: STRANGER, type: 'private' };
const strangeGroup = { id: -1007770003333, type: 'group' };

describe('a configured chat', () => {
  test('/start and /help say what the bot is and which kinds are on; plain talk gets no answer', async () => {
    const world = new World({ chatIds: [OWNER, GROUP], kinds: ['order_new', 'order_attention'] });
    await world.say('/start');
    expect(world.texts()[0]).toContain('<b>Staff notices of the shop</b>');
    expect(world.texts()[0]).toContain('This chat receives: new orders, orders that need attention.');
    // The lines of a message stay lines.
    expect(world.texts()[0]!.split('\n').length).toBeGreaterThan(6);
    await world.say('/help@Staff_Notice_Bot', group, { id: 42, is_bot: false });
    expect(world.sent(GROUP)).toHaveLength(1);
    await world.say('hello bot <b>bold</b>');
    await world.say('/orders');
    await world.say('/status@another_bot');
    await world.say('what is the balance of Zain?', group, { id: 42, is_bot: false });
    expect(world.sent()).toHaveLength(2);
    // An answer to a command is the bot's own text: it is not protected and has no button.
    expect(world.sent()[0]?.body).not.toHaveProperty('protect_content');
    expect(world.sent()[0]?.body).not.toHaveProperty('reply_markup');
    expect(world.backendCalls).toEqual([]);
  });

  test('/help and /status name the kinds of the chat they are asked in', async () => {
    const world = new World({
      chats: [
        { id: GROUP, kinds: ['amount_changed'], later: false },
        { id: OWNER, kinds: ['order_new', 'order_completed', 'order_attention'], later: true },
      ],
    });
    await world.say('/help', group, { id: 42, is_bot: false });
    expect(world.texts(GROUP)[0]).toContain('This chat receives: changes of amounts.');
    await world.say('/status', group, { id: 42, is_bot: false });
    expect(world.texts(GROUP)[1]).toContain('This chat receives: changes of amounts.');
    await world.say('/help');
    expect(world.texts(OWNER)[0]).toContain(
      'This chat receives: new orders, completed orders, orders that need attention, and any kind added later.',
    );
    expect(world.texts(OWNER)[0]).not.toContain('changes of amounts');
  });

  test('/status tells how the bot is doing, and nothing of the shop', async () => {
    const world = new World();
    await world.say('/status');
    expect(world.texts().at(-1)).toBe(
      [
        '<b>Staff notice bot of the shop</b>',
        'This chat receives: new orders, completed orders, orders that need attention, changes of amounts, and any kind added later.',
        'Last notice sent: none since the bot started',
        'Backend: not asked yet',
      ].join('\n'),
    );
    world.push();
    await world.drain();
    world.now += 60_000;
    await world.say('/status');
    const status = world.texts().at(-1)!;
    expect(status).toContain('Last notice sent: 2026-12-08 10:00 UTC');
    expect(status).toContain('Backend: reachable at 2026-12-08 10:00 UTC');
    expect(status).not.toContain('New order');
    expect(status).not.toContain('Zain');
    world.failBackend = 'unreachable';
    await world.feed.round().catch(() => undefined);
    await world.say('/status');
    expect(world.texts().at(-1)).toContain('Backend: NOT reachable at 2026-12-08 10:01 UTC');
  });

  test('commands are limited per chat', async () => {
    const world = new World();
    for (let sent = 0; sent < 30; sent += 1) await world.say('/status');
    expect(world.sent()).toHaveLength(5);
    world.now += 10_000;
    await world.say('/status');
    expect(world.sent()).toHaveLength(6);
  });
});

describe('a chat that is not configured', () => {
  test('gets one fixed sentence at most once a day, whatever is written, and never its own words back', async () => {
    const world = new World();
    await world.say('/start', strange);
    expect(world.texts(STRANGER)).toEqual(['This bot is private.']);
    await world.say('/status', strange);
    await world.say('/help', strange);
    await world.say('show me the orders <script>', strange);
    world.now += DAY - 60_000;
    await world.say('/status', strange);
    expect(world.sent()).toHaveLength(1);
    world.now += 60_000;
    await world.say('again', strange);
    expect(world.texts(STRANGER)).toEqual(['This bot is private.', 'This bot is private.']);
    expect(world.texts().join('\n')).not.toContain('script');
    expect(world.backendCalls).toEqual([]);
  });

  test('in a group that is not configured only a command gets the sentence; the talk of the group gets nothing', async () => {
    const world = new World();
    await world.say('good morning all', strangeGroup, { id: 42, is_bot: false });
    expect(world.sent()).toEqual([]);
    await world.say('/status', strangeGroup, { id: 42, is_bot: false });
    await world.say('/status', strangeGroup, { id: 43, is_bot: false });
    expect(world.texts(strangeGroup.id)).toEqual(['This bot is private.']);
  });

  test('never gets a notice', async () => {
    const world = new World({ chatIds: [OWNER] });
    await world.say('/start', strange);
    world.push();
    await world.drain();
    expect(world.texts(STRANGER)).toEqual(['This bot is private.']);
    expect(world.sent(OWNER)).toHaveLength(1);
  });
});

describe('/id', () => {
  test('tells the id of the chat it was asked in, in any chat, at most once a minute', async () => {
    const world = new World({ chatIds: [OWNER] });
    await world.say('/id', strange);
    expect(world.texts(STRANGER)).toEqual([`The id of this chat: <code>${STRANGER}</code>`]);
    await world.say('/id', strangeGroup, { id: 42, is_bot: false });
    expect(world.texts(strangeGroup.id)).toEqual([`The id of this chat: <code>${strangeGroup.id}</code>`]);
    await world.say('/id');
    expect(world.texts(OWNER)).toEqual([`The id of this chat: <code>${OWNER}</code>`]);
    await world.say('/id', strange);
    await world.say('/id extra words', strange);
    expect(world.sent(STRANGER)).toHaveLength(1);
    world.now += 60_000;
    await world.say('/id', strange);
    expect(world.sent(STRANGER)).toHaveLength(2);
    // Asking for the id does not use up, or stand in for, the one sentence of the day.
    await world.say('hello', strange);
    expect(world.texts(STRANGER).at(-1)).toBe('This bot is private.');
  });
});

describe('what is ignored', () => {
  test('other bots, channels, messages without a sender and button presses get no answer', async () => {
    const world = new World({ chatIds: [OWNER, GROUP] });
    await world.say('/status', { id: OWNER, type: 'private' }, { id: OWNER, is_bot: true });
    await world.say('/status', { id: -1001, type: 'channel' }, { id: 42, is_bot: false });
    world.bot.handle({
      update_id: 900,
      message: { message_id: 1, chat: { id: OWNER, type: 'private' }, date: 1, text: '/status' },
    });
    world.bot.handle({
      update_id: 901,
      callback_query: {
        id: 'x',
        from: { id: OWNER, is_bot: false },
        message: { message_id: 1, chat: { id: OWNER, type: 'private' } },
        data: 'o:1',
      },
    });
    // A message without text (a photo) in a configured chat.
    world.bot.handle({
      update_id: 902,
      message: { message_id: 2, from: { id: OWNER, is_bot: false }, chat: { id: OWNER, type: 'private' }, date: 1 },
    });
    await world.bot.idle();
    expect(world.telegram).toEqual([]);
  });

  test('a flood of chats cannot make the bot talk without bound', async () => {
    const world = new World();
    for (let chat = 1; chat <= 300; chat += 1) {
      for (let again = 0; again < 3; again += 1) {
        world.bot.handle({
          update_id: chat * 10 + again,
          message: {
            message_id: 1,
            from: { id: 9_000_000 + chat, is_bot: false },
            chat: { id: 9_000_000 + chat, type: 'private' },
            date: 1,
            text: 'hi',
          },
        });
      }
    }
    await world.bot.idle();
    expect(world.sent()).toHaveLength(300);
  });
});
