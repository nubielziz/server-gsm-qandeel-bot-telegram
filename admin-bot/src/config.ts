// The configuration of the admin bot, read once at start. A wrong or missing value stops the start with a message that
// names the variable and never its value.
import { ConfigError, type Env, type LogLevel, isWebhookSecret, readSecret, requireSecret } from '@gsm-bots/shared';
import { KNOWN_KINDS, type KnownKind } from './backend/schemas';

/** How the bot receives updates. */
export type UpdatesMode = 'polling' | 'webhook';

/** Everything the bot reads from its environment. */
export interface Config {
  readonly logLevel: LogLevel;
  readonly telegram: {
    /** The token BotFather gave for THIS bot. Secret. */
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
  readonly notify: {
    /** The chats that receive the notices: a person's private chat (positive id) or a staff group (negative id). */
    readonly chatIds: readonly number[];
    /** The kinds that are sent. `null`: every kind, also one this version does not know by name. */
    readonly kinds: readonly KnownKind[] | null;
    /** The least seconds between two messages to one chat. */
    readonly sendIntervalSeconds: number;
    /** Seconds between two reads of the notice feed when nothing waits. */
    readonly pollSeconds: number;
    /** Send notices as protected messages (Telegram then stops forwarding and saving them). */
    readonly protectContent: boolean;
  };
  /** The origin of the staff console, for the "Open in the console" link; absent: notices carry no link. */
  readonly console: { readonly origin?: string };
  /** The local HTTP listener: the health check, and the webhook in webhook mode. */
  readonly http: { readonly host: string; readonly port: number };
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
 * @param allowHttp whether plain http is accepted (the backend on a private network); every other origin is always https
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

/** The most chats one bot serves: each gets every notice, and Telegram limits what one bot may send in all. */
export const MAX_NOTIFY_CHATS = 20;

/**
 * Reads the chats that receive the notices.
 *
 * @returns 1 to 20 different chat ids
 * @throws {ConfigError} without the value that was wrong: a chat id is kept out of everything the program prints
 */
function chatIds(env: Env): readonly number[] {
  const shape = `NOTIFY_CHAT_IDS must be 1 to ${MAX_NOTIFY_CHATS} chat ids separated by commas (whole numbers; the id of a group is negative).`;
  const parts = text(env, 'NOTIFY_CHAT_IDS')
    .split(',')
    .map((part) => part.trim());
  if (parts.length > MAX_NOTIFY_CHATS) throw new ConfigError(shape);
  const ids: number[] = [];
  for (const part of parts) {
    const id = /^-?[1-9]\d{0,15}$/.test(part) ? Number(part) : Number.NaN;
    if (!Number.isSafeInteger(id)) throw new ConfigError(shape);
    if (ids.includes(id)) throw new ConfigError('NOTIFY_CHAT_IDS names one chat twice.');
    ids.push(id);
  }
  return ids;
}

/** Reads the kinds that are switched on; nothing set means every kind. */
function kinds(env: Env): readonly KnownKind[] | null {
  const raw = env.NOTICE_KINDS?.trim();
  if (raw === undefined || raw === '') return null;
  const known: readonly string[] = KNOWN_KINDS;
  const chosen = raw.split(',').map((part) => part.trim());
  if (chosen.some((kind) => !known.includes(kind))) {
    throw new ConfigError(`NOTICE_KINDS must be a list of: ${KNOWN_KINDS.join(', ')}.`);
  }
  // Kept in the fixed order of the known kinds, each once.
  return KNOWN_KINDS.filter((kind) => chosen.includes(kind));
}

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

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
    const path = text(env, 'WEBHOOK_PATH', '/telegram/admin-bot');
    if (!/^\/[A-Za-z0-9/_-]{1,100}$/.test(path))
      throw new ConfigError('WEBHOOK_PATH must be a simple path such as /telegram/admin-bot.');
    webhook = { url: `${publicOrigin}${path}`, path, secret };
  }

  const key = requireSecret(env, 'BOT_SERVICE_KEY');
  if (key.length < 43) {
    // 32 random bytes are 43 characters in base64url and 64 in hex.
    throw new ConfigError('BOT_SERVICE_KEY must be at least 43 characters (32 random bytes).');
  }
  if (key === readSecret(env, 'USER_BOT_SERVICE_KEY')) {
    throw new ConfigError('BOT_SERVICE_KEY must not be the key of the user bot: the admin bot has its own.');
  }
  const keyId = text(env, 'BOT_SERVICE_KEY_ID', 'admin-bot');
  if (!/^[a-z0-9-]{1,32}$/.test(keyId)) throw new ConfigError('BOT_SERVICE_KEY_ID must be 1 to 32 of a-z, 0-9 and -.');
  if (keyId === 'user-bot') throw new ConfigError('BOT_SERVICE_KEY_ID must not be the key id of the user bot.');

  // Kept out of the object below so a missing token is reported before anything else about Telegram.
  const botToken = requireSecret(env, 'TELEGRAM_BOT_TOKEN');
  for (const [other, owner] of [
    ['USER_BOT_TELEGRAM_TOKEN', 'user bot'],
    ['ALERTS_TELEGRAM_BOT_TOKEN', 'alerts bot'],
  ] as const) {
    if (botToken === readSecret(env, other)) {
      throw new ConfigError(`TELEGRAM_BOT_TOKEN must not be the token of the ${owner}: the admin bot has its own.`);
    }
  }

  const consoleSet = (env.CONSOLE_ORIGIN?.trim() ?? '') !== '';

  return {
    logLevel,
    telegram: { botToken, mode, ...(webhook ? { webhook } : {}) },
    backend: {
      origin: origin(env, 'BACKEND_ORIGIN', flag(env, 'BACKEND_ALLOW_HTTP', false)),
      keyId,
      key,
      timeoutMs: integer(env, 'BACKEND_TIMEOUT_MS', 15_000, 1_000, 60_000),
    },
    notify: {
      chatIds: chatIds(env),
      kinds: kinds(env),
      sendIntervalSeconds: integer(env, 'SEND_INTERVAL_SECONDS', 3, 1, 60),
      pollSeconds: integer(env, 'NOTICE_POLL_SECONDS', 3, 1, 300),
      protectContent: flag(env, 'PROTECT_CONTENT', true),
    },
    console: consoleSet ? { origin: origin(env, 'CONSOLE_ORIGIN', false) } : {},
    http: { host: text(env, 'HTTP_HOST', '127.0.0.1'), port: integer(env, 'HTTP_PORT', 8082, 1, 65_535) },
  };
}
