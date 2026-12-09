import { describe, expect, test } from 'bun:test';
import { ConfigError } from '@gsm-bots/shared';
import { type ServiceField } from '../src/backend/schemas';
import { canonicalText, signatureHeader } from '../src/backend/signing';
import { type Action, decode, encode } from '../src/bot/callbacks';
import { checkAnswer, isImei, matchingOptions } from '../src/bot/fields';
import { formatMoney, fromUnits, times, toUnits } from '../src/bot/money';
import { loadConfig } from '../src/config';
import { opusPacketSamples, opusSeconds } from '../src/voice/ogg';
import { BOT_TOKEN, IMEI, IMEI_2, SERVICE_KEY } from './harness';
import { oggOpus } from './ogg-fixture';

const field = (fieldType: ServiceField['fieldType'], extra: Partial<ServiceField> = {}): ServiceField => ({
  key: 'f',
  label: 'F',
  fieldType,
  required: true,
  options: [],
  isMainInput: true,
  ...extra,
});

describe('fields', () => {
  test('an IMEI needs 15 digits and the right check digit', () => {
    expect(isImei(IMEI)).toBe(true);
    expect(isImei(IMEI_2)).toBe(true);
    expect(isImei('490154203237519')).toBe(false);
    expect(isImei('49015420323751')).toBe(false);
    expect(isImei('49015420323751a')).toBe(false);
  });

  test('one IMEI is a value; several are one order each only where that is allowed', () => {
    expect(checkAnswer(field('imei'), ` ${IMEI} `, true)).toEqual({ ok: true, value: IMEI });
    expect(checkAnswer(field('imei'), `${IMEI}\n${IMEI_2}`, true)).toEqual({
      ok: true,
      value: IMEI,
      imeis: [IMEI, IMEI_2],
    });
    expect(checkAnswer(field('imei'), `${IMEI}\n${IMEI_2}`, false).ok).toBe(false);
    expect(checkAnswer(field('imei', { isMainInput: false }), `${IMEI}\n${IMEI_2}`, true).ok).toBe(false);
    expect(checkAnswer(field('imei'), `${IMEI}\n${IMEI}`, true)).toMatchObject({ ok: false });
    expect(checkAnswer(field('imei'), `${IMEI}\n123`, true)).toMatchObject({ ok: false });
    expect(checkAnswer(field('imei_bulk'), `${IMEI}, ${IMEI_2}`, true)).toEqual({
      ok: true,
      value: `${IMEI}\n${IMEI_2}`,
    });
  });

  test('other types', () => {
    expect(checkAnswer(field('number'), '12', true)).toEqual({ ok: true, value: '12' });
    expect(checkAnswer(field('number'), '1.5', true).ok).toBe(false);
    expect(checkAnswer(field('select', { options: ['Red', 'Blue'] }), 'blue', true)).toEqual({
      ok: true,
      value: 'Blue',
    });
    expect(checkAnswer(field('select', { options: ['Red', 'Blue'] }), 'green', true).ok).toBe(false);
    expect(checkAnswer(field('serial'), 'ABC\nDEF', true).ok).toBe(false);
    expect(checkAnswer(field('text'), 'bad\u0007bell', true).ok).toBe(false);
    expect(checkAnswer(field('text'), 'x'.repeat(2001), true).ok).toBe(false);
    expect(checkAnswer(field('text'), '   ', true).ok).toBe(false);
    expect(matchingOptions(['iPhone 15', 'iPhone 16', 'Pixel'], 'iphone').map((option) => option.index)).toEqual([
      0, 1,
    ]);
  });
});

describe('button data', () => {
  const actions: Action[] = [
    { kind: 'menu' },
    { kind: 'noop' },
    { kind: 'linkMove' },
    { kind: 'linkKeep' },
    { kind: 'orders', page: 3 },
    { kind: 'order', orderId: 123456 },
    { kind: 'cancelDo', orderId: 9 },
    { kind: 'category', categoryId: 4, page: 0 },
    { kind: 'buy', serviceId: 77 },
    { kind: 'option', draft: 'a1b2c3d4', field: 1, option: 999 },
    { kind: 'optionPage', draft: 'a1b2c3d4', field: 0, page: 2 },
    { kind: 'skip', draft: 'a1b2c3d4', field: 2 },
    { kind: 'quantity', draft: 'a1b2c3d4', quantity: 5 },
    { kind: 'confirm', draft: 'a1b2c3d4', nonce: '0123456789abcdef0123456789abcdef' },
  ];

  test('every action survives a round trip and fits Telegram’s 64 bytes', () => {
    for (const action of actions) {
      const data = encode(action);
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      expect(decode(data)).toEqual(action);
    }
  });

  test('anything this program did not write is refused', () => {
    for (const data of [
      '',
      'o:',
      'o:0',
      'o:-1',
      'o:1e3',
      'o:01',
      'o:1:2',
      'o:9999999999999999',
      'ok:XYZ',
      'ok:a1b2c3d4:1',
      // A Confirm without the nonce of its summary (the older form of the button), or with one of the wrong shape.
      'ok:a1b2c3d4',
      'ok:a1b2c3d4:0123456789ABCDEF0123456789ABCDEF',
      'q:a1b2c3d4:0',
      'op:a1b2c3d4:1',
      'zz:1',
      'c:1',
      'buy:1;drop',
      'o:1:2:3:4',
    ]) {
      expect(decode(data)).toBeUndefined();
    }
  });
});

describe('money', () => {
  test('sums are exact and amounts read well', () => {
    expect(times('0.1000', 3)).toBe('0.3000');
    expect(times('19.9900', 100)).toBe('1999.0000');
    expect(fromUnits(toUnits('-3.5000'))).toBe('-3.5000');
    expect(() => toUnits('1.5')).toThrow();
    expect(formatMoney('12.5000', 'USD')).toBe('12.50 USD');
    expect(formatMoney('0.1250', 'USD')).toBe('0.125 USD');
    expect(formatMoney('7.0001', 'USD')).toBe('7.0001 USD');
  });
});

describe('signing', () => {
  test('the canonical text and the header are fixed', () => {
    const parts = {
      method: 'post',
      pathAndQuery: '/bot/v1/users/1/orders?x=1',
      body: '{"a":1}',
      timestamp: 1_700_000_000,
      nonce: 'AAAAAAAAAAAAAAAAAAAAAA',
    };
    expect(canonicalText(parts)).toBe(
      [
        'v1',
        '1700000000',
        'AAAAAAAAAAAAAAAAAAAAAA',
        'POST',
        '/bot/v1/users/1/orders?x=1',
        '015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862',
      ].join('\n'),
    );
    const header = signatureHeader('user-bot', SERVICE_KEY, parts);
    expect(header).toMatch(/^keyId=user-bot,t=1700000000,n=AAAAAAAAAAAAAAAAAAAAAA,v1=[0-9a-f]{64}$/);
    expect(signatureHeader('user-bot', SERVICE_KEY, { ...parts, body: '{"a":2}' })).not.toBe(header);
    expect(signatureHeader('user-bot', SERVICE_KEY, { ...parts, pathAndQuery: '/bot/v1/users/2/orders?x=1' })).not.toBe(
      header,
    );
  });
});

describe('config', () => {
  const env = {
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    BACKEND_ORIGIN: 'https://api.example',
    BOT_SERVICE_KEY: SERVICE_KEY,
    SHOP_ORIGIN: 'https://shop.example',
  };

  test('the smallest configuration polls and listens on the loopback only', () => {
    const config = loadConfig(env);
    expect(config.telegram.mode).toBe('polling');
    expect(config.http.host).toBe('127.0.0.1');
    expect(config.shop.connectPath).toBe('/en/account/telegram');
    expect(() => loadConfig({ ...env, SHOP_CONNECT_PATH: '/x#a b' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...env, SHOP_CONNECT_PATH: '//evil' })).toThrow(ConfigError);
  });

  test('refusals name the variable and never its value', () => {
    const refuse = (change: Record<string, string | undefined>): string => {
      try {
        loadConfig({ ...env, ...change });
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        return (error as Error).message;
      }
      throw new Error('accepted');
    };
    expect(refuse({ TELEGRAM_BOT_TOKEN: undefined })).toContain('TELEGRAM_BOT_TOKEN');
    expect(refuse({ BOT_SERVICE_KEY: 'too-short-key' })).not.toContain('too-short-key');
    expect(refuse({ BACKEND_ORIGIN: 'http://api.internal' })).toContain('BACKEND_ORIGIN');
    expect(refuse({ BACKEND_ORIGIN: 'https://user:pw@api.example' })).not.toContain('pw');
    expect(refuse({ SHOP_ORIGIN: 'http://shop.example' })).toContain('SHOP_ORIGIN');
    expect(refuse({ SHOP_ORIGIN: 'https://shop.example/path' })).toContain('SHOP_ORIGIN');
    expect(refuse({ UPDATES_MODE: 'webhook' })).toContain('WEBHOOK_SECRET');
    expect(refuse({ ALERTS_TELEGRAM_BOT_TOKEN: BOT_TOKEN })).toContain('alerts bot');
    expect(refuse({ LIMIT_ORDERS_PER_HOUR: '0' })).toContain('LIMIT_ORDERS_PER_HOUR');
    expect(
      loadConfig({ ...env, BACKEND_ORIGIN: 'http://api.internal:3000', BACKEND_ALLOW_HTTP: 'true' }).backend.origin,
    ).toBe('http://api.internal:3000');
  });

  test('webhook mode needs a strong secret and a public https origin', () => {
    const config = loadConfig({
      ...env,
      UPDATES_MODE: 'webhook',
      WEBHOOK_SECRET: 's'.repeat(40),
      WEBHOOK_PUBLIC_ORIGIN: 'https://bot.example',
    });
    expect(config.telegram.webhook).toEqual({
      url: 'https://bot.example/telegram/user-bot',
      path: '/telegram/user-bot',
      secret: 's'.repeat(40),
    });
    expect(() =>
      loadConfig({
        ...env,
        UPDATES_MODE: 'webhook',
        WEBHOOK_SECRET: 'short',
        WEBHOOK_PUBLIC_ORIGIN: 'https://bot.example',
      }),
    ).toThrow(ConfigError);
  });
});

describe('message layout', () => {
  // A message is built line by line in the source. A template that runs over several source lines would put the
  // indentation of the source into the chat, and a formatter that reflows it would remove line breaks: neither may happen.
  test('no message template of the bot runs over more than one source line', async () => {
    const { Glob } = await import('bun');
    const offenders: string[] = [];
    for await (const file of new Glob('src/**/*.ts').scan({ cwd: `${import.meta.dir}/..`, absolute: true })) {
      // Comments quote the template's name in backticks; only code is read.
      const source = (await Bun.file(file).text()).replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
      for (const match of source.matchAll(/(?<!`)\bhtml`([^`]*)`/g)) {
        if (match[1]!.includes('\n')) offenders.push(`${file}: ${match[1]!.slice(0, 40)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('the length of an Ogg Opus recording', () => {
  test('is read from its audio packets', () => {
    expect(opusSeconds(oggOpus(4))).toBe(4);
    expect(opusSeconds(oggOpus(120))).toBe(120);
    // Filler inside the packets changes the size, not the length.
    expect(opusSeconds(oggOpus(6, 30_000))).toBe(6);
  });

  test('ignores a granule position that lies about the length', () => {
    expect(opusSeconds(oggOpus(120, 0, 312n + 5n * 48_000n))).toBe(120);
  });

  test('counts every packet code and configuration as a decoder does', () => {
    expect(opusPacketSamples(19 << 3, undefined)).toBe(960); // CELT 20 ms, one frame
    expect(opusPacketSamples((19 << 3) | 1, undefined)).toBe(1920); // two frames
    expect(opusPacketSamples((16 << 3) | 3, 0x86)).toBe(6 * 120); // code 3: six frames of 2.5 ms
    expect(opusPacketSamples(3 << 3, undefined)).toBe(2880); // SILK 60 ms
    expect(opusPacketSamples(13 << 3, undefined)).toBe(960); // hybrid 20 ms
  });

  test('is unknown for anything that is not an Ogg Opus stream', () => {
    expect(opusSeconds(new Uint8Array(4000))).toBeUndefined();
    expect(opusSeconds(new TextEncoder().encode('OggS but nothing after'))).toBeUndefined();
    const whole = oggOpus(4);
    expect(opusSeconds(whole.subarray(0, whole.length - 10))).toBeUndefined();
    const notOpus = oggOpus(4);
    notOpus.set(new TextEncoder().encode('Vorbis!!'), 28);
    expect(opusSeconds(notOpus)).toBeUndefined();
  });
});
