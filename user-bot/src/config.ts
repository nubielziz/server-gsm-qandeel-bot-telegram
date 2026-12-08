// The configuration of the user bot, read once at start. A wrong or missing value stops the start with a message that names
// the variable and never its value.
import { ConfigError, type Env, type LogLevel, isWebhookSecret, readSecret, requireSecret } from '@gsm-bots/shared';

/** How the bot receives updates. */
export type UpdatesMode = 'polling' | 'webhook';

/** Everything the bot reads from its environment. */
export interface Config {
  readonly logLevel: LogLevel;
  readonly telegram: {
    /** The token BotFather gave. Secret. */
    readonly botToken: string;
    readonly mode: UpdatesMode;
    /** Webhook mode only: the public HTTPS address Telegram posts to, and the secret it sends back. */
    readonly webhook?: { readonly url: string; readonly path: string; readonly secret: string };
  };
  readonly backend: {
    /** The origin of the API, without a trailing slash. */
    readonly origin: string;
    /** The id of the service key (which key the backend should check the signature with). */
    readonly keyId: string;
    /** The service key the requests are signed with. Secret. */
    readonly key: string;
    readonly timeoutMs: number;
  };
  readonly shop: {
    /** The public origin of the shop, for the links the bot shows. */
    readonly origin: string;
    /** The page of the shop where an account connects Telegram, with the part of the page when it has one. */
    readonly connectPath: string;
  };
  /** The local HTTP listener: the health check, and the webhook in webhook mode. */
  readonly http: { readonly host: string; readonly port: number };
  readonly limits: {
    /** Messages and taps one person may send in a burst, and how many they regain a second. */
    readonly userBurst: number;
    readonly userPerSecond: number;
    /** Order confirmations one person may make an hour. */
    readonly ordersPerHour: number;
    /** Wrong connect codes one person may send an hour. */
    readonly linkAttemptsPerHour: number;
  };
  /** Send order results as protected messages (Telegram then stops forwarding and saving them). */
  readonly protectResults: boolean;
  /** Seconds between two reads of the notice feed. */
  readonly noticePollSeconds: number;
  /** The search by voice note; absent when it is switched off (`VOICE_SEARCH`). */
  readonly voice?: VoiceConfig;
}

/** The search by meaning: an index of the service names in the bot's memory, and a rerank model for the order. */
export interface SearchConfig {
  /** The embedding model, as OpenRouter names it; absent when the search by meaning is switched off (`SEARCH_EMBED_MODEL=off`). */
  readonly embedModel?: string;
  /** The length of the vectors. */
  readonly embedDimensions: number;
  /** The rerank model, as OpenRouter names it; absent when that step is switched off (`SEARCH_RERANK_MODEL=off`). */
  readonly rerankModel?: string;
  /** The timeout of one embedding or rerank call of a search, in milliseconds. */
  readonly timeoutMs: number;
  /** Minutes between two refreshes of the index. */
  readonly refreshMinutes: number;
  /** Whether typed searches (`/find`) use the paid steps too, and not only voice notes. */
  readonly typed: boolean;
  /** Typed searches one person may have read by the models a minute, and all people together an hour. */
  readonly perMinute: number;
  readonly perHourAll: number;
}

/** What the search by voice note needs. */
export interface VoiceConfig {
  /** The OpenRouter API key. Secret. */
  readonly apiKey: string;
  /** The speech model, as OpenRouter names it. */
  readonly model: string;
  /** The longest voice note accepted, in seconds. */
  readonly maxSeconds: number;
  /** The timeout of one transcription, in milliseconds. */
  readonly timeoutMs: number;
  /** `deny`: only providers that do not keep or train on the audio or the text. */
  readonly dataCollection: 'deny' | 'allow';
  /**
   * The language model that turns what was heard into search phrases, as OpenRouter names it; absent when that step is
   * switched off (`VOICE_MEANING_MODEL=off`) and the words of the sentence are searched as they are.
   */
  readonly meaningModel?: string;
  /** The timeout of that step, in milliseconds: short, because the search works without it. */
  readonly meaningTimeoutMs: number;
  /** The language of the voice notes when it is fixed (`en`, `ar`); absent lets the speech model hear which it is. */
  readonly language?: 'en' | 'ar';
  /** The search by meaning and the rerank model (`SEARCH_*`). */
  readonly search: SearchConfig;
  /** Voice notes one person may send a minute and a day, and all people together an hour (the bill's ceiling). */
  readonly perMinute: number;
  readonly perDay: number;
  readonly perHourAll: number;
  /** When set, only these Telegram users may search by voice (a trial); everybody else is told to type. */
  readonly onlyUserIds?: ReadonlySet<number>;
}

function text(env: Env, name: string, fallback?: string): string {
  const value = env[name]?.trim();
  if (value !== undefined && value !== '') return value;
  if (fallback !== undefined) return fallback;
  throw new ConfigError(`${name} is required.`);
}

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function flag(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new ConfigError(`${name} must be true or false.`);
}

/**
 * Reads an origin (scheme, host and optional port; nothing else).
 *
 * @param allowHttp whether plain http is accepted (the backend on a private network); the shop origin is always https
 */
function origin(env: Env, name: string, allowHttp: boolean): string {
  const raw = text(env, name);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${name} must be an address such as https://example.com.`);
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw new ConfigError(`${name} must start with https://${allowHttp ? ' (or http:// on a private network)' : ''}.`);
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || url.pathname !== '/') {
    throw new ConfigError(`${name} must be an origin only: no path, query, user or password.`);
  }
  return url.origin;
}

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

/**
 * Reads the name of an optional model.
 *
 * @returns the name as OpenRouter writes it, or `undefined` when the variable is `off`
 * @throws {ConfigError} when the value is neither
 */
function modelName(env: Env, name: string, fallback: string): string | undefined {
  const value = text(env, name, fallback);
  if (value === 'off') return undefined;
  if (!/^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._:-]{0,95}$/.test(value)) {
    throw new ConfigError(`${name} must be a model name such as ${fallback}, or off.`);
  }
  return value;
}

/**
 * Reads the settings of the search by voice note.
 *
 * @returns the settings, or `undefined` when `VOICE_SEARCH` is not `true` (the key is then not read at all)
 * @throws {ConfigError} when it is switched on without a usable key, or a value is wrong
 */
function voice(env: Env): VoiceConfig | undefined {
  if (!flag(env, 'VOICE_SEARCH', false)) return undefined;
  const apiKey = requireSecret(env, 'OPENROUTER_API_KEY');
  if (!/^[\x21-\x7e]{20,512}$/.test(apiKey)) {
    throw new ConfigError('OPENROUTER_API_KEY must be 20 to 512 printable characters without spaces.');
  }
  for (const other of ['TELEGRAM_BOT_TOKEN', 'BOT_SERVICE_KEY', 'WEBHOOK_SECRET']) {
    if (readSecret(env, other) === apiKey)
      throw new ConfigError(`OPENROUTER_API_KEY must not be the value of ${other}.`);
  }
  const model = text(env, 'VOICE_MODEL', 'microsoft/mai-transcribe-2.5');
  if (!/^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._:-]{0,95}$/.test(model)) {
    throw new ConfigError('VOICE_MODEL must be a model name such as microsoft/mai-transcribe-2.5.');
  }
  const meaningModel = text(env, 'VOICE_MEANING_MODEL', 'deepseek/deepseek-v4.1-flash');
  if (meaningModel !== 'off' && !/^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._:-]{0,95}$/.test(meaningModel)) {
    throw new ConfigError('VOICE_MEANING_MODEL must be a model name such as deepseek/deepseek-v4.1-flash, or off.');
  }
  const dataCollection = text(env, 'VOICE_DATA_COLLECTION', 'deny');
  if (dataCollection !== 'deny' && dataCollection !== 'allow') {
    throw new ConfigError('VOICE_DATA_COLLECTION must be deny or allow.');
  }
  const language = text(env, 'VOICE_LANGUAGE', 'auto');
  if (language !== 'auto' && language !== 'en' && language !== 'ar') {
    throw new ConfigError('VOICE_LANGUAGE must be auto, en or ar.');
  }
  const embedModel = modelName(env, 'SEARCH_EMBED_MODEL', 'google/gemini-embedding-2');
  const rerankModel = modelName(env, 'SEARCH_RERANK_MODEL', 'mongodb/rerank-3-lite');
  const rawIds = env['VOICE_ONLY_USER_IDS']?.trim() ?? '';
  let onlyUserIds: Set<number> | undefined;
  if (rawIds !== '') {
    onlyUserIds = new Set();
    for (const part of rawIds.split(',')) {
      const id = part.trim();
      if (!/^[1-9]\d{0,15}$/.test(id)) {
        throw new ConfigError('VOICE_ONLY_USER_IDS must be Telegram user ids separated by commas.');
      }
      onlyUserIds.add(Number(id));
    }
  }
  return {
    apiKey,
    model,
    maxSeconds: integer(env, 'VOICE_MAX_SECONDS', 20, 3, 60),
    timeoutMs: integer(env, 'VOICE_TIMEOUT_MS', 20_000, 2_000, 60_000),
    dataCollection,
    ...(meaningModel === 'off' ? {} : { meaningModel }),
    meaningTimeoutMs: integer(env, 'VOICE_MEANING_TIMEOUT_MS', 4_000, 1_000, 15_000),
    ...(language === 'auto' ? {} : { language }),
    search: {
      ...(embedModel === undefined ? {} : { embedModel }),
      embedDimensions: integer(env, 'SEARCH_EMBED_DIMENSIONS', 768, 128, 3_072),
      ...(rerankModel === undefined ? {} : { rerankModel }),
      timeoutMs: integer(env, 'SEARCH_TIMEOUT_MS', 4_000, 1_000, 15_000),
      refreshMinutes: integer(env, 'SEARCH_INDEX_REFRESH_MINUTES', 30, 5, 1_440),
      typed: flag(env, 'SEARCH_TYPED', true),
      perMinute: integer(env, 'LIMIT_SEARCH_PER_MINUTE', 10, 1, 120),
      perHourAll: integer(env, 'LIMIT_SEARCH_PER_HOUR_ALL', 1_000, 1, 100_000),
    },
    perMinute: integer(env, 'LIMIT_VOICE_PER_MINUTE', 6, 1, 60),
    perDay: integer(env, 'LIMIT_VOICE_PER_DAY', 60, 1, 10_000),
    perHourAll: integer(env, 'LIMIT_VOICE_PER_HOUR_ALL', 600, 1, 100_000),
    ...(onlyUserIds ? { onlyUserIds } : {}),
  };
}

/**
 * Reads and checks the configuration.
 *
 * @param env the environment (`process.env`)
 * @returns the configuration
 * @throws {ConfigError} naming the first variable that is missing or wrong
 */
export function loadConfig(env: Env): Config {
  const logLevel = text(env, 'LOG_LEVEL', 'info') as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) throw new ConfigError('LOG_LEVEL must be debug, info, warn or error.');

  const mode = text(env, 'UPDATES_MODE', 'polling');
  if (mode !== 'polling' && mode !== 'webhook') throw new ConfigError('UPDATES_MODE must be polling or webhook.');

  let webhook: Config['telegram']['webhook'];
  if (mode === 'webhook') {
    const secret = requireSecret(env, 'WEBHOOK_SECRET');
    if (!isWebhookSecret(secret)) {
      throw new ConfigError('WEBHOOK_SECRET must be 32 to 256 characters of A-Z, a-z, 0-9, _ and -.');
    }
    const publicOrigin = origin(env, 'WEBHOOK_PUBLIC_ORIGIN', false);
    const path = text(env, 'WEBHOOK_PATH', '/telegram/user-bot');
    if (!/^\/[A-Za-z0-9/_-]{1,100}$/.test(path))
      throw new ConfigError('WEBHOOK_PATH must be a simple path such as /telegram/user-bot.');
    webhook = { url: `${publicOrigin}${path}`, path, secret };
  }

  const key = requireSecret(env, 'BOT_SERVICE_KEY');
  if (key.length < 43) {
    // 32 random bytes are 43 characters in base64url and 64 in hex.
    throw new ConfigError('BOT_SERVICE_KEY must be at least 43 characters (32 random bytes).');
  }
  const keyId = text(env, 'BOT_SERVICE_KEY_ID', 'user-bot');
  if (!/^[a-z0-9-]{1,32}$/.test(keyId)) throw new ConfigError('BOT_SERVICE_KEY_ID must be 1 to 32 of a-z, 0-9 and -.');

  // The card that connects Telegram is a part of the profile page; the part's name after `#` takes the person to it.
  const connectPath = text(env, 'SHOP_CONNECT_PATH', '/en/account/telegram');
  if (!/^\/(?!\/)[A-Za-z0-9/_-]{0,100}(#[A-Za-z0-9_-]{1,40})?$/.test(connectPath)) {
    throw new ConfigError('SHOP_CONNECT_PATH must be a simple path, with an optional #part.');
  }

  // Kept out of the object below so a missing token is reported before anything else about Telegram.
  const botToken = requireSecret(env, 'TELEGRAM_BOT_TOKEN');
  if (readSecret(env, 'TELEGRAM_BOT_TOKEN') === readSecret(env, 'ALERTS_TELEGRAM_BOT_TOKEN')) {
    throw new ConfigError('TELEGRAM_BOT_TOKEN must not be the token of the alerts bot: the user bot has its own.');
  }

  const voiceConfig = voice(env);

  return {
    logLevel,
    telegram: { botToken, mode, ...(webhook ? { webhook } : {}) },
    backend: {
      origin: origin(env, 'BACKEND_ORIGIN', flag(env, 'BACKEND_ALLOW_HTTP', false)),
      keyId,
      key,
      timeoutMs: integer(env, 'BACKEND_TIMEOUT_MS', 15_000, 1_000, 60_000),
    },
    shop: { origin: origin(env, 'SHOP_ORIGIN', false), connectPath },
    http: { host: text(env, 'HTTP_HOST', '127.0.0.1'), port: integer(env, 'HTTP_PORT', 8081, 1, 65_535) },
    limits: {
      userBurst: integer(env, 'LIMIT_USER_BURST', 20, 1, 1_000),
      userPerSecond: integer(env, 'LIMIT_USER_PER_SECOND', 1, 1, 100),
      ordersPerHour: integer(env, 'LIMIT_ORDERS_PER_HOUR', 60, 1, 10_000),
      linkAttemptsPerHour: integer(env, 'LIMIT_LINK_ATTEMPTS_PER_HOUR', 5, 1, 100),
    },
    protectResults: flag(env, 'PROTECT_RESULTS', false),
    noticePollSeconds: integer(env, 'NOTICE_POLL_SECONDS', 3, 1, 300),
    ...(voiceConfig ? { voice: voiceConfig } : {}),
  };
}
