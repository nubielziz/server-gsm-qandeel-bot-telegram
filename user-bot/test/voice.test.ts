// The search by voice note: what the bot does with a voice note, what it sends to the speech service, and what it never does.
import { describe, expect, test } from 'bun:test';
import { ConfigError, createLogger } from '@gsm-bots/shared';
import { loadConfig } from '../src/config';
import { TEXT } from '../src/bot/screens';
import { KEYTERMS } from '../src/voice/keyterms';
import { MAX_TRANSCRIPT_LENGTH, OpenRouterTranscriber, TranscribeError, oneLine } from '../src/voice/transcriber';
import { BOT_TOKEN, IMEI, SERVICE_KEY, USER, World } from './harness';

const API_KEY = `sk-or-v1-${'a1b2c3d4'.repeat(8)}`;

/** The calls the bot made to Telegram for files. */
const downloads = (world: World): number => world.telegram.filter((call) => call.method === 'download').length;

describe('a voice note', () => {
  test('is turned into text, searched as a transcript, and answered with what was heard and the services', async () => {
    const world = new World();
    world.linked.add(USER);
    world.heard = 'I need to unlock an iPhone 14 from T-Mobile';
    await world.speak(6);

    expect(world.telegram.map((call) => call.method)).toContain('sendChatAction');
    expect(world.telegram.find((call) => call.method === 'getFile')?.body).toEqual({ file_id: 'voice-1' });
    expect(downloads(world)).toBe(1);
    expect(world.transcribed).toEqual([4000]);
    expect(world.searches).toEqual([{ q: 'I need to unlock an iPhone 14 from T-Mobile', spoken: 'true' }]);
    expect(world.last()).toContain('I heard: <b>“I need to unlock an iPhone 14 from T-Mobile”</b>');
    expect(world.last()).toContain('1 service, best match first.');
    expect(world.buttons()[0]?.text).toContain('iPhone <Unlock> & Check · 10.00 USD');
    expect(world.buttons()[0]?.callback_data).toBe('s:7');
  });

  test('says once where the recording goes, and never writes what was said to the log', async () => {
    const world = new World();
    world.linked.add(USER);
    world.heard = 'samsung zebra frp';
    await world.speak();
    expect(world.last()).toContain(TEXT.voiceNotice);
    await world.speak();
    expect(world.last()).toContain('samsung zebra frp');
    expect(world.last()).not.toContain(TEXT.voiceNotice);
    expect(world.log).toContain('A voice note was searched.');
    expect(world.log).not.toContain('zebra');
    expect(world.log).not.toContain(String(USER));
    expect(world.log).not.toContain(BOT_TOKEN);
  });

  test('shows what was heard as text, whatever it holds', async () => {
    const world = new World();
    world.linked.add(USER);
    world.heard = '<a href="https://evil.example">free</a> & <b>bold</b>';
    await world.speak();
    expect(world.last()).toContain(
      '&lt;a href=&quot;https://evil.example&quot;&gt;free&lt;/a&gt; &amp; &lt;b&gt;bold&lt;/b&gt;',
    );
    expect(world.last()).not.toContain('<a href');
  });

  test('is only ever a search: spoken commands and confirmations do nothing', async () => {
    const world = new World();
    world.linked.add(USER);
    for (const said of ['/unlink', 'confirm order', 'yes disconnect', `buy service 7 for ${IMEI}`]) {
      world.heard = said;
      await world.speak();
    }
    expect(world.linked.has(USER)).toBe(true);
    expect(world.placements()).toEqual([]);
    expect(world.searches.map((search) => search.q)).toEqual([
      '/unlink',
      'confirm order',
      'yes disconnect',
      `buy service 7 for ${IMEI}`,
    ]);
    expect(world.backendCalls.every((call) => call.method === 'GET')).toBe(true);
  });

  test('never fills in an order form: the recording is not even downloaded', async () => {
    const world = new World();
    world.linked.add(USER);
    await world.pressData('buy:7');
    world.heard = IMEI;
    await world.speak();
    expect(world.last()).toBe(TEXT.voiceInOrder);
    expect(downloads(world)).toBe(0);
    expect(world.transcribed).toEqual([]);
    // The form is still open and takes the typed answer.
    await world.say(IMEI);
    expect(world.last()).toContain('Model');
  });

  test('of a chat that is not connected is not downloaded and not paid for', async () => {
    const world = new World();
    await world.speak();
    expect(world.last()).toContain('Connect your account');
    expect(downloads(world)).toBe(0);
    expect(world.transcribed).toEqual([]);
  });

  test('is answered like any other non-text message when voice search is off or the person is not in the trial', async () => {
    const off = new World({}, false);
    off.linked.add(USER);
    await off.speak();
    expect(off.last()).toBe(TEXT.textOnly);
    expect(downloads(off)).toBe(0);
    await off.say('/help');
    expect(off.last()).not.toContain('voice note');

    const trial = new World({}, { onlyUserIds: new Set([USER]) });
    trial.linked.add(USER);
    trial.linked.add(2002);
    await trial.speak(4, 2002);
    expect(trial.last()).toBe(TEXT.textOnly);
    expect(trial.transcribed).toEqual([]);
    await trial.say('/help', 2002);
    expect(trial.last()).not.toContain('voice note');
    await trial.speak(4, USER);
    expect(trial.last()).toContain('I heard:');
    await trial.say('/help');
    expect(trial.last()).toContain('voice note');
    expect(trial.last()).toContain(TEXT.voiceNotice);
  });

  test('that is too long is refused before the download, and one that lies about its size during it', async () => {
    const world = new World();
    world.linked.add(USER);
    await world.speak(21);
    expect(world.last()).toContain('up to 20 seconds');
    await world.speak(5, USER, { file_size: 1_000_001 });
    expect(world.last()).toContain('up to 20 seconds');
    expect(downloads(world)).toBe(0);

    // Telegram's message says five seconds; the file itself is larger than any voice note of that length.
    world.voiceBytes = 1_000_001;
    await world.speak(5);
    expect(downloads(world)).toBe(1);
    expect(world.last()).toContain('up to 20 seconds');
    expect(world.transcribed).toEqual([]);
    expect(world.searches).toEqual([]);
  });

  test('is limited per person, and for everybody together', async () => {
    const world = new World({}, { perMinute: 2 });
    world.linked.add(USER);
    await world.speak();
    await world.speak();
    await world.speak();
    expect(world.last()).toBe(TEXT.voiceTooMany);
    expect(world.transcribed).toHaveLength(2);
    world.now += 31_000;
    await world.speak();
    expect(world.transcribed).toHaveLength(3);

    const daily = new World({}, { perDay: 1 });
    daily.linked.add(USER);
    await daily.speak();
    daily.now += 3_600_000;
    await daily.speak();
    expect(daily.last()).toBe(TEXT.voiceTooMany);
    expect(daily.transcribed).toHaveLength(1);

    const shared = new World({}, { perHourAll: 1 });
    shared.linked.add(USER);
    shared.linked.add(2002);
    await shared.speak(4, USER);
    await shared.speak(4, 2002);
    expect(shared.last()).toBe(TEXT.voiceBusy);
    expect(shared.transcribed).toHaveLength(1);
  });

  test('that the speech service cannot take is answered plainly and does not count against the person', async () => {
    const world = new World({}, { perMinute: 1 });
    world.linked.add(USER);
    world.speechFails = 'limited';
    await world.speak();
    expect(world.last()).toBe(TEXT.voiceBusy);
    world.speechFails = 'unreachable';
    await world.speak();
    expect(world.last()).toBe(TEXT.voiceFailed);
    world.speechFails = undefined;
    world.heard = 'samsung frp';
    await world.speak();
    expect(world.last()).toContain('I heard:');
    expect(world.searches).toHaveLength(1);
  });

  test('with no words in it is not searched, and one that matches nothing says so', async () => {
    const world = new World();
    world.linked.add(USER);
    for (const nothing of ['', '... ?!']) {
      world.heard = nothing;
      await world.speak();
      expect(world.last()).toBe(TEXT.voiceNothing);
    }
    expect(world.searches).toEqual([]);

    world.heard = 'a toaster';
    world.found = 0;
    await world.speak();
    expect(world.last()).toContain('I heard: <b>“a toaster”</b>');
    expect(world.last()).toContain('No service matched.');
    expect(world.buttons().map((button) => button.text)).toEqual(['All groups', '🏠 Menu']);
  });
});

describe('/find', () => {
  test('searches typed words as they are, on the same route', async () => {
    const world = new World();
    world.linked.add(USER);
    world.found = 10;
    await world.say('/find   iphone   14  unlock');
    expect(world.searches).toEqual([{ q: 'iphone 14 unlock', spoken: null }]);
    expect(world.last()).toContain('<b>Services matching “iphone 14 unlock”</b>');
    expect(world.last()).toContain('The 10 best matches.');
    expect(world.buttons()).toHaveLength(12);

    await world.say('/find x');
    expect(world.last()).toBe(TEXT.findHint);
    await world.say(`/find ${'word '.repeat(100)}`);
    expect(world.searches.at(-1)?.q?.length).toBeLessThanOrEqual(300);
  });
});

describe('the speech service', () => {
  const audio = new Uint8Array([79, 103, 103, 83, 0, 2, 255, 1]);

  /** A transcriber whose requests are recorded and answered in turn. */
  function service(answers: Array<Response | Error>, options: { dataCollection?: 'deny' | 'allow' } = {}) {
    const calls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
    let log = '';
    const transcriber = new OpenRouterTranscriber({
      apiKey: API_KEY,
      model: 'microsoft/mai-transcribe-2.5',
      timeoutMs: 1000,
      dataCollection: options.dataCollection ?? 'deny',
      logger: createLogger({
        level: 'debug',
        sink: (line) => {
          log += line;
        },
      }),
      fetch: ((url: string, init: RequestInit) => {
        calls.push({ url, init, body: JSON.parse(init.body as string) as Record<string, unknown> });
        const next = answers.shift();
        if (next === undefined) throw new Error('no answer left');
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
      }) as unknown as typeof fetch,
    });
    return { transcriber, calls, log: () => log };
  }
  const refusal = (status: number, message: string): Response =>
    Response.json({ error: { code: status, message } }, { status });

  test('is sent the recording, the model, the language and the trade words, and nothing about the person', async () => {
    const { transcriber, calls } = service([Response.json({ text: ' Samsung  FRP\nbypass ', usage: { seconds: 3 } })]);
    expect(await transcriber.transcribe(audio)).toBe('Samsung FRP bypass');
    expect(calls).toHaveLength(1);
    const { url, init, body } = calls[0]!;
    expect(url).toBe('https://openrouter.ai/api/v1/audio/transcriptions');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers).toEqual({ authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' });
    expect(Object.keys(body).sort()).toEqual(['input_audio', 'keyterms', 'language', 'model', 'provider']);
    expect(body.model).toBe('microsoft/mai-transcribe-2.5');
    expect(body.language).toBe('en');
    expect(body.input_audio).toEqual({ data: Buffer.from(audio).toString('base64'), format: 'ogg' });
    expect(body.keyterms).toEqual([...KEYTERMS]);
    expect(body.provider).toEqual({ data_collection: 'deny' });

    const open = service([Response.json({ text: 'x' })], { dataCollection: 'allow' });
    await open.transcriber.transcribe(audio);
    expect(open.calls[0]!.body.provider).toBeUndefined();
  });

  test('a model that refuses the word list is asked once more without it, and not sent the list again', async () => {
    const { transcriber, calls, log } = service([
      refusal(400, 'keyterms is not supported by this model'),
      Response.json({ text: 'iphone unlock' }),
      Response.json({ text: 'again' }),
    ]);
    expect(await transcriber.transcribe(audio)).toBe('iphone unlock');
    expect(await transcriber.transcribe(audio)).toBe('again');
    expect(calls.map((call) => 'keyterms' in call.body)).toEqual([true, false, false]);
    expect(log()).toContain('refused the word list');

    // A 400 that is not about the list leaves the list on for the next recording.
    const other = service([refusal(400, 'bad audio'), refusal(400, 'bad audio'), Response.json({ text: 'ok' })]);
    const error = await other.transcriber.transcribe(audio).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TranscribeError);
    expect((error as TranscribeError).failure).toBe('refused');
    await other.transcriber.transcribe(audio);
    expect(other.calls.map((call) => 'keyterms' in call.body)).toEqual([true, false, true]);
  });

  test('its failures are told apart, and none of them carries the key or the service’s words', async () => {
    const cases: Array<[Response | Error, string, number]> = [
      [refusal(401, `No auth credentials found for ${API_KEY}`), 'refused', 401],
      [refusal(402, 'Insufficient credits'), 'limited', 402],
      [refusal(429, 'Rate limited'), 'limited', 429],
      [refusal(503, 'No provider available'), 'unreachable', 503],
      [new TypeError(`fetch failed with Bearer ${API_KEY}`), 'unreachable', 0],
      [new Response('<html>', { status: 200 }), 'bad_answer', 200],
      [Response.json({ words: 'no text' }), 'bad_answer', 200],
    ];
    for (const [answer, failure, status] of cases) {
      const { transcriber, log } = service([answer]);
      const error = (await transcriber.transcribe(audio).catch((caught: unknown) => caught)) as TranscribeError;
      expect(error).toBeInstanceOf(TranscribeError);
      expect(error.failure).toBe(failure as TranscribeError['failure']);
      expect(error.status).toBe(status);
      expect(`${error.message} ${error.stack ?? ''}`).not.toContain(API_KEY);
      expect(error.message).not.toContain('credits');
      expect(log()).not.toContain(API_KEY);
    }
  });

  test('its text is put on one line and cut', () => {
    expect(oneLine('  iPhone\u0000 14\r\n\tPro​ Max  ')).toBe('iPhone 14 Pro Max');
    expect(oneLine('ｉＰｈｏｎｅ')).toBe('iPhone');
    expect(oneLine('word '.repeat(200)).length).toBeLessThanOrEqual(MAX_TRANSCRIPT_LENGTH);
    expect(oneLine(' \n ')).toBe('');
  });

  test('the word list fits the limits of the service', () => {
    expect(KEYTERMS.length).toBeGreaterThan(50);
    expect(KEYTERMS.length).toBeLessThanOrEqual(1000);
    expect(new Set(KEYTERMS.map((term) => term.toLowerCase())).size).toBe(KEYTERMS.length);
    for (const term of KEYTERMS) expect(term).toMatch(/^[\x20-\x7e]{1,100}$/);
  });
});

describe('the voice settings', () => {
  const env = {
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    BACKEND_ORIGIN: 'https://api.example',
    BOT_SERVICE_KEY: SERVICE_KEY,
    SHOP_ORIGIN: 'https://shop.example',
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

  test('voice search is off unless it is switched on, and the key is then not read', () => {
    expect(loadConfig(env).voice).toBeUndefined();
    expect(loadConfig({ ...env, OPENROUTER_API_KEY_FILE: '/nonexistent/key' }).voice).toBeUndefined();
    expect(loadConfig({ ...env, VOICE_SEARCH: 'false', OPENROUTER_API_KEY: API_KEY }).voice).toBeUndefined();
  });

  test('switched on, it needs a key and has careful defaults', () => {
    expect(refuse({ VOICE_SEARCH: 'true' })).toContain('OPENROUTER_API_KEY');
    const { voice } = loadConfig({ ...env, VOICE_SEARCH: 'true', OPENROUTER_API_KEY: API_KEY });
    expect(voice).toEqual({
      apiKey: API_KEY,
      model: 'microsoft/mai-transcribe-2.5',
      maxSeconds: 20,
      timeoutMs: 20_000,
      dataCollection: 'deny',
      perMinute: 6,
      perDay: 60,
      perHourAll: 600,
    });
    const trial = loadConfig({
      ...env,
      VOICE_SEARCH: 'true',
      OPENROUTER_API_KEY: API_KEY,
      VOICE_ONLY_USER_IDS: '1001, 2002',
      VOICE_MODEL: 'openai/whisper-large-v3-turbo',
      VOICE_DATA_COLLECTION: 'allow',
    }).voice;
    expect([...(trial?.onlyUserIds ?? [])]).toEqual([1001, 2002]);
    expect(trial?.model).toBe('openai/whisper-large-v3-turbo');
    expect(trial?.dataCollection).toBe('allow');
  });

  test('refusals name the variable and never its value', () => {
    const on = { VOICE_SEARCH: 'true', OPENROUTER_API_KEY: API_KEY };
    expect(refuse({ ...on, OPENROUTER_API_KEY: 'short key' })).not.toContain('short key');
    expect(refuse({ ...on, OPENROUTER_API_KEY: SERVICE_KEY })).toContain('BOT_SERVICE_KEY');
    expect(refuse({ ...on, OPENROUTER_API_KEY: SERVICE_KEY })).not.toContain(SERVICE_KEY);
    expect(refuse({ ...on, VOICE_MODEL: 'https://evil.example/model' })).toContain('VOICE_MODEL');
    expect(refuse({ ...on, VOICE_DATA_COLLECTION: 'maybe' })).toContain('VOICE_DATA_COLLECTION');
    expect(refuse({ ...on, VOICE_ONLY_USER_IDS: '1001;2002' })).toContain('VOICE_ONLY_USER_IDS');
    expect(refuse({ ...on, VOICE_MAX_SECONDS: '600' })).toContain('VOICE_MAX_SECONDS');
    expect(refuse({ ...on, LIMIT_VOICE_PER_DAY: '0' })).toContain('LIMIT_VOICE_PER_DAY');
  });
});
