// The answers of the backend's staff notice routes (`/bot/admin/v1`), as zod schemas. The bot reads only these fields; a
// field the backend adds later is ignored. One notice that does not fit is passed over on its own (see `feedItems`), so a
// single bad row cannot stop the feed for everybody.
import { z } from 'zod';

/** The kinds of notice this version knows by name. A newer backend may send others: they are shown with a plain icon. */
export const KNOWN_KINDS = ['order_new', 'order_completed', 'order_attention', 'amount_changed'] as const;
export type KnownKind = (typeof KNOWN_KINDS)[number];

/** The name of a stream of the feed: the backend may keep one stream or several; the bot treats the name as a label. */
export const streamName = z.string().regex(/^[a-z_]{1,32}$/);

/** Where a notice stands in its stream. */
const position = z.number().int().positive().safe();

/**
 * One staff notice.
 *
 * The contract asks for a title of at most 200 characters and at most 12 lines of at most 300 characters each. The schema
 * accepts more (a slip of the backend should cost a cut line, not a lost notice); the message builder cuts to the contract.
 */
export const noticeSchema = z.object({
  stream: streamName,
  /** The bot reports the last position it has dealt with, per stream. */
  position,
  /** A known kind, or a word of a newer backend. Lower-case letters, digits and `_`. */
  kind: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  /** When the thing happened (ISO 8601, UTC). */
  occurredAt: z.string().min(16).max(40),
  /** Plain text. */
  title: z.string().min(1).max(1000),
  /** Plain text, one fact a line ("Account: Zain Mobile Hub"). */
  lines: z.array(z.string().max(4000)).max(100),
  /** A path of the console ("/orders?order=1042"), or null. */
  link: z.string().max(300).nullable(),
});
export type Notice = z.infer<typeof noticeSchema>;

/** The envelope of the feed. Each notice is checked on its own afterwards. */
export const noticeFeedSchema = z.object({ notices: z.array(z.unknown()).max(500) });

/** The least the bot must be able to read of a notice to move past it: where it stands. */
export const noticePlaceSchema = z.object({ stream: streamName, position });

/** One entry of the feed as the bot sees it: a notice, or the place of a notice that could not be read. */
export type FeedItem =
  | { readonly stream: string; readonly position: number; readonly notice: Notice }
  | { readonly stream: string; readonly position: number; readonly notice?: undefined };

/** The error body of the backend (problem+json). */
export const problemSchema = z.object({
  status: z.number().int(),
  code: z.string().max(100),
  detail: z.string().max(2000).optional(),
});
export type Problem = z.infer<typeof problemSchema>;
