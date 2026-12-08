// Every message the bot sends, as pure functions from data to text and buttons. All texts of the bot are in this file.
// Values that come from outside this program (the title and the lines of a notice, its link, a chat id) only enter a message
// through the `html` template, which escapes them.
import { type InlineKeyboard, type SafeHtml, html, joinHtml, truncate } from '@gsm-bots/shared';
import type { KnownKind, Notice } from '../backend/schemas';
import { consoleUrl } from './links';

/** A message ready to send. */
export interface Screen {
  readonly html: string;
  readonly keyboard?: InlineKeyboard;
}

/**
 * The most characters of one message of notices. Telegram allows 4096 after it has read the markup; counting the markup too
 * and stopping at 3500 keeps every message inside the limit with room to spare.
 */
export const MAX_MESSAGE = 3500;
/** What the contract allows one notice: the bot cuts to it instead of refusing a notice that is over. */
const MAX_TITLE = 200;
const MAX_LINES = 12;
const MAX_LINE = 300;

const ICON: ReadonlyMap<string, string> = new Map<KnownKind, string>([
  ['order_new', '🆕'],
  ['order_completed', '✅'],
  ['order_attention', '⚠️'],
  ['amount_changed', '💰'],
]);
/** The icon of a kind this version does not know by name. */
const OTHER_ICON = '🔔';

const KIND_WORDS: Record<KnownKind, string> = {
  order_new: 'new orders',
  order_completed: 'completed orders',
  order_attention: 'orders that need attention',
  amount_changed: 'changes of amounts',
};

/** The short fixed texts. */
export const TEXT = {
  private: 'This bot is private.',
  open: 'Open in the console',
} as const;

/** An ISO time as `2026-12-08 09:30 UTC`; nothing when the text is not a time. */
function when(iso: string): string | undefined {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return undefined;
  const utc = new Date(time).toISOString();
  return `${utc.slice(0, 10)} ${utc.slice(11, 16)} UTC`;
}

/** A value on one line: line breaks and runs of white space become one space. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** The longest start of a plain value whose escaped form takes at most `room` characters. */
function startThatFits(value: string, room: number): string {
  let length = Math.min(value.length, Math.max(0, room));
  while (length > 0 && html`${value.slice(0, length)}`.html.length > room) length -= 1;
  // Half of a character that is written as two code units is dropped with its other half.
  if (length > 0 && /[\uD800-\uDBFF]/.test(value.charAt(length - 1))) length -= 1;
  return value.slice(0, length);
}

/**
 * The text of one notice: an icon for its kind, the title in bold, its lines, the time, and the link when it has one.
 *
 * The title is cut to 200 characters, the lines to 12 of 300 characters each, and the whole to `max`: what does not fit is
 * left out from the end and marked with "…". A cut is made in the plain value, before it is escaped, so no markup is broken.
 *
 * @param notice a notice of the feed
 * @param url the address behind "Open in the console", written into the text; nothing for no link in the text
 * @param max the most characters of the result, markup included
 * @returns the text in Telegram's HTML
 */
export function noticeText(notice: Notice, url?: string, max = MAX_MESSAGE): string {
  const head = html`${ICON.get(notice.kind) ?? OTHER_ICON} <b>${truncate(oneLine(notice.title), MAX_TITLE)}</b>`;
  const tail: SafeHtml[] = [];
  const time = when(notice.occurredAt);
  if (time !== undefined) tail.push(html`🕒 ${time}`);
  if (url !== undefined) tail.push(html`<a href="${url}">${TEXT.open}</a>`);

  const lines = notice.lines.map(oneLine).filter((line) => line !== '');
  const shown = lines.slice(0, MAX_LINES).map((line) => truncate(line, MAX_LINE));
  let complete = lines.length <= MAX_LINES;
  // What the lines may take, each with the line break before it.
  let room = max - head.html.length - tail.reduce((sum, piece) => sum + 1 + piece.html.length, 0);
  const body: SafeHtml[] = [];
  let marked = false;
  for (const [index, line] of shown.entries()) {
    const whole = html`${line}`;
    // A line that is not the last one leaves room for the mark that says something was left out.
    const reserve = complete && index === shown.length - 1 ? 0 : 2;
    if (1 + whole.html.length + reserve <= room) {
      body.push(whole);
      room -= 1 + whole.html.length;
      continue;
    }
    complete = false;
    const start = startThatFits(line, room - 2);
    if (start !== '') {
      body.push(html`${start}…`);
      marked = true;
    }
    break;
  }
  if (!complete && !marked) body.push(html`…`);
  return joinHtml([head, ...body, ...tail]).html;
}

/**
 * Packs waiting notices into one message: as many whole notices as fit, oldest first. A notice is never cut to make room for
 * another; the first one alone is cut only when it is longer than a message.
 *
 * One notice: its link is a button under the message. Several: each notice carries its own link in the text, so a link
 * stays beside the notice it belongs to.
 *
 * @param notices the waiting notices, oldest first; at least one
 * @param consoleOrigin the origin of the console, or nothing for no links
 * @param max the most characters of the message
 * @returns how many notices of the start of the list are in the message, and the message
 */
export function packNotices(
  notices: readonly Notice[],
  consoleOrigin?: string,
  max = MAX_MESSAGE,
): { readonly count: number; readonly screen: Screen } {
  const first = notices[0];
  if (first === undefined) throw new Error('There is no notice to pack.');
  const texts: string[] = [];
  let length = 0;
  for (const notice of notices) {
    const text = noticeText(notice, consoleUrl(consoleOrigin, notice.link), max);
    // Two line breaks stand between two notices.
    const added = texts.length === 0 ? text.length : 2 + text.length;
    if (texts.length > 0 && length + added > max) break;
    texts.push(text);
    length += added;
  }
  if (texts.length === 1) {
    const url = consoleUrl(consoleOrigin, first.link);
    return {
      count: 1,
      screen: {
        html: noticeText(first, undefined, max),
        ...(url === undefined ? {} : { keyboard: [[{ text: TEXT.open, url }]] }),
      },
    };
  }
  return { count: texts.length, screen: { html: texts.join('\n\n') } };
}

/** The kinds one chat gets: the known ones, and whether a kind a newer backend adds comes too. */
export interface ChatKinds {
  readonly kinds: readonly KnownKind[];
  readonly later: boolean;
}

/** The kinds a chat gets, in words. */
function kindWords({ kinds, later }: ChatKinds): string {
  const words = kinds.map((kind) => KIND_WORDS[kind]);
  if (!later) return words.join(', ');
  return words.length === 0 ? 'any kind added later' : `${words.join(', ')}, and any kind added later`;
}

/** The answer to `/start` and `/help` in a configured chat. */
export function helpScreen(kinds: ChatKinds): Screen {
  return {
    html: joinHtml([
      html`<b>Staff notices of the shop</b>`,
      html``,
      html`This chat receives: ${kindWords(kinds)}.`,
      html``,
      html`/status - whether the bot is working`,
      html`/id - the id of this chat`,
      html`/help - this text`,
      html``,
      html`The bot only reports. It takes no other command and changes nothing in the shop.`,
    ]).html,
  };
}

/** What `/status` tells: which kinds the chat gets and how the bot itself is doing, and nothing of the shop. */
export interface StatusFacts extends ChatKinds {
  /** When the last message of notices was sent, in milliseconds; nothing since the bot started. */
  readonly lastSentAt?: number;
  /** When the feed was last asked, in milliseconds; nothing yet. */
  readonly lastRoundAt?: number;
  /** Whether the backend answered then. */
  readonly backendReachable?: boolean;
}

/** The answer to `/status` in a configured chat. */
export function statusScreen(facts: StatusFacts): Screen {
  const at = (ms: number): string => when(new Date(ms).toISOString()) ?? '';
  const backend =
    facts.lastRoundAt === undefined || facts.backendReachable === undefined
      ? 'not asked yet'
      : `${facts.backendReachable ? 'reachable' : 'NOT reachable'} at ${at(facts.lastRoundAt)}`;
  return {
    html: joinHtml([
      html`<b>Staff notice bot of the shop</b>`,
      html`This chat receives: ${kindWords(facts)}.`,
      html`Last notice sent: ${facts.lastSentAt === undefined ? 'none since the bot started' : at(facts.lastSentAt)}`,
      html`Backend: ${backend}`,
    ]).html,
  };
}

/** The answer to `/id`: the id of the chat it was asked in, for the bot's configuration. */
export function idScreen(chatId: number): Screen {
  return { html: html`The id of this chat: <code>${chatId}</code>`.html };
}

/** The one sentence a chat that is not configured gets. */
export function privateScreen(): Screen {
  return { html: html`${TEXT.private}`.html };
}
