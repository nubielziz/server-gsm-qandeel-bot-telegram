// The logger of every bot: one JSON line per event on stdout, with secrets and personal text kept out.
//
// Rules the code relies on:
// - a field whose name looks like a secret is replaced by "[redacted]", whatever its value;
// - a string value that looks like a bot token or a long opaque token is replaced too, so a secret that reaches a log line
//   inside an error text does not survive;
// - callers never pass message texts, order results or link tokens as fields (the redaction is the second line of defence,
//   not the first).

/** The levels, in order of weight. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** What a log line may carry besides its message. */
export type LogFields = Readonly<Record<string, unknown>>;

/** A logger bound to a component name. */
export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger for a part of the program; its name is added to every line. */
  child(component: string): Logger;
}

const WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_NAME = /token|secret|authorization|cookie|password|signature|api[-_]?key|csrf/i;
/** A Telegram bot token: digits, a colon, 30 or more URL-safe characters. */
const BOT_TOKEN = /\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g;
/** Any run of 32 or more URL-safe characters: session tokens, link tokens, signatures. */
const OPAQUE = /\b[A-Za-z0-9_-]{32,}\b/g;
const MAX_STRING = 500;
const MAX_DEPTH = 4;

/**
 * Removes what must not reach a log from one string.
 *
 * @param text any text, for example the message of an error
 * @returns the text with bot tokens and long opaque tokens replaced, cut to 500 characters
 */
export function redactText(text: string): string {
  const cleaned = text.replace(BOT_TOKEN, '[bot-token]').replace(OPAQUE, '[token]');
  return cleaned.length > MAX_STRING ? `${cleaned.slice(0, MAX_STRING)}…` : cleaned;
}

function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error) return { name: value.name, message: redactText(value.message) };
  if (depth >= MAX_DEPTH) return '[deep]';
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = SECRET_NAME.test(key) ? '[redacted]' : redactValue(inner, depth + 1);
    }
    return out;
  }
  return '[unserializable]';
}

/**
 * Removes what must not reach a log from the fields of a line.
 *
 * @param fields the fields a caller passed
 * @returns a plain object safe to print
 */
export function redactFields(fields: LogFields): Record<string, unknown> {
  return redactValue(fields, 0) as Record<string, unknown>;
}

/** Where the lines go; tests replace it. */
export type LogSink = (line: string) => void;

/**
 * Makes a logger.
 *
 * @param options the lowest level printed, the component name, and where lines go (stdout by default)
 * @returns the logger
 */
export function createLogger(options: { level: LogLevel; component?: string; sink?: LogSink }): Logger {
  const sink: LogSink = options.sink ?? ((line) => void process.stdout.write(`${line}\n`));
  const write = (level: LogLevel, message: string, fields?: LogFields): void => {
    if (WEIGHT[level] < WEIGHT[options.level]) return;
    const line = {
      time: new Date().toISOString(),
      level,
      ...(options.component === undefined ? {} : { component: options.component }),
      message: redactText(message),
      ...(fields === undefined ? {} : redactFields(fields)),
    };
    sink(JSON.stringify(line));
  };
  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    child: (component) =>
      createLogger({
        level: options.level,
        component: options.component === undefined ? component : `${options.component}.${component}`,
        sink,
      }),
  };
}

/**
 * A short, stable stand-in for a Telegram user id in logs.
 *
 * Why: a Telegram id is personal data; a log needs to tell two users apart, not to name them. The value is the first 10 hex
 * characters of SHA-256 of the id and a salt of the installation, so a log line cannot be joined to a Telegram account without
 * the salt.
 *
 * @param id the Telegram user id
 * @param salt a secret of the installation (the bot derives it from its service key)
 * @returns ten hex characters
 */
export function userTag(id: number, salt: string): string {
  return new Bun.CryptoHasher('sha256').update(`${salt}:${id}`).digest('hex').slice(0, 10);
}
