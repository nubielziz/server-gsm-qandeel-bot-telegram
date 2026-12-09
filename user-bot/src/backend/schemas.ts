// The answers of the backend's bot routes (`/bot/v1`), as zod schemas. The bot reads only these fields; a field the backend
// adds later is ignored, and an answer that does not fit is treated as a failure of the backend, never trusted half-read.
import { z } from 'zod';

/** Money on the wire: a decimal string with exactly four decimals, optionally negative (a balance). */
export const money = z.string().regex(/^-?\d{1,14}\.\d{4}$/);
const id = z.number().int().positive();
const isoDate = z.string().min(20).max(40);

/** The rank kinds: a merchant orders from its wallet in the chat; a retail account orders in the shop. */
export const rankKind = z.enum(['merchant', 'retail']);
export type RankKind = z.infer<typeof rankKind>;

/** The account a Telegram user is connected to, with its wallet. */
export const accountSchema = z.object({
  id,
  name: z.string().max(200),
  rank: z.object({ name: z.string().max(100), kind: rankKind }),
  currency: z.string().length(3),
  wallet: z.object({
    available: money,
    balance: money,
    reserved: money,
    /** Null when the rank has no credit. */
    creditLimit: money.nullable(),
    frozen: z.boolean(),
  }),
  /** Whether this account may place orders from the chat. */
  canOrder: z.boolean(),
});
export type Account = z.infer<typeof accountSchema>;

/** The answer of claiming a connect code. */
export const linkClaimSchema = z.object({
  account: z.object({ id, name: z.string().max(200), rank: z.object({ kind: rankKind }) }),
});

/** A group of services. */
export const categorySchema = z.object({ id, name: z.string().max(200), serviceCount: z.number().int().nonnegative() });
export type Category = z.infer<typeof categorySchema>;

/** The service types of the catalog. */
export const serviceType = z.enum(['imei', 'server', 'remote', 'file', 'rent']);

/** One row of a service list, at the price this account pays. */
export const serviceRowSchema = z.object({
  id,
  name: z.string().max(300),
  type: serviceType,
  category: z.object({ id, name: z.string().max(200) }),
  price: money,
  currency: z.string().length(3),
  deliveryTime: z.string().max(200).nullable(),
});
export type ServiceRow = z.infer<typeof serviceRowSchema>;

/** A page of the names of the services on offer (the bot's meaning index is built from them). */
export const serviceNamesSchema = z.object({
  services: z.array(z.object({ id, name: z.string().max(300), category: z.string().max(200) })).max(500),
  next: id.nullable(),
});
export type ServiceNamesPage = z.infer<typeof serviceNamesSchema>;

/** The field types of an order form. */
export const fieldType = z.enum([
  'text',
  'number',
  'select',
  'textarea',
  'imei',
  'imei_bulk',
  'imeisv',
  'serial',
  'iccid',
  'eid',
  'meid',
  'ecid',
  'mac_address',
  'mi_lock_code',
  'box_sn',
]);
export type FieldType = z.infer<typeof fieldType>;

/** One question of an order form. */
export const fieldSchema = z.object({
  key: z.string().min(1).max(100),
  label: z.string().max(200),
  fieldType,
  required: z.boolean(),
  options: z.array(z.string().max(200)).max(1000),
  isMainInput: z.boolean(),
});
export type ServiceField = z.infer<typeof fieldSchema>;

/** One service with its order form. */
export const serviceDetailSchema = serviceRowSchema.extend({
  info: z.string().max(20_000).nullable(),
  minQty: z.number().int().positive(),
  maxQty: z.number().int().positive(),
  qtyOptions: z.array(z.number().int().positive()).max(100),
  fields: z.array(fieldSchema).max(50),
  /** False when the order must be made in the shop (a file to upload, or a rank that pays at the checkout). */
  orderable: z.boolean(),
  /** The page of the service in the shop, when it has one. */
  shopPath: z.string().max(300).nullable(),
  /** Whether several IMEIs may be sent at once, one order each (the ranks that order from a price list). */
  bulkImeis: z.boolean(),
});
export type ServiceDetail = z.infer<typeof serviceDetailSchema>;

/** What a buyer must accept before an order of the shop's checkout is paid. */
export const consentPurpose = z.enum(['terms', 'privacy', 'refund_policy', 'withdrawal_waiver']);
export type ConsentPurpose = z.infer<typeof consentPurpose>;

/**
 * What an order would cost now, worked out by the backend for exactly these answers: the bot never prices an order itself.
 * For a rank that pays at the shop's checkout it is also a prepared checkout: `quoteId` names it, and `consent` lists what
 * pressing Confirm accepts.
 */
export const quoteSchema = z.object({
  quoteId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .nullable(),
  /** How many orders Confirm places (several for a list of IMEIs). */
  orders: z.number().int().positive().max(100),
  subtotal: money,
  tax: money,
  total: money,
  currency: z.string().length(3),
  /** What the account can spend now, in the same currency as `total`. */
  available: money,
  consent: z
    .object({
      purposes: z.array(consentPurpose).min(1).max(4),
      /** The legal pages of the shop behind the purposes: plain paths of the shop. */
      documents: z
        .array(z.object({ purpose: consentPurpose, title: z.string().min(1).max(100), path: z.string().max(300) }))
        .max(4),
    })
    .nullable(),
});
export type Quote = z.infer<typeof quoteSchema>;

/** The states of an order. */
export const orderStatus = z.enum(['pending', 'processing', 'completed', 'rejected']);
export type OrderStatus = z.infer<typeof orderStatus>;

// An order arrives in the shape the shop's own pages read (`GET /client/orders`), and is turned here into the few fields the
// bot shows. Everything else of the backend's row is dropped.
const orderRowWire = z.object({
  id,
  status: orderStatus,
  service: z.object({ id, name: z.string().max(300) }),
  /** The main input of the order (the IMEI, the serial…); `''` when the service has none. */
  imei: z.string().max(4000),
  quantity: z.number().int().positive(),
  totalPrice: money,
  currency: z.string().length(3),
  createdAt: isoDate,
  completedAt: isoDate.nullable(),
});

function rowOf(wire: z.infer<typeof orderRowWire>) {
  const { imei, ...rest } = wire;
  return { ...rest, input: imei === '' ? null : imei };
}

/** One row of an order list. `input` is the main input of the order; null when the service has none. */
export const orderRowSchema = orderRowWire.transform(rowOf);
export type OrderRow = z.infer<typeof orderRowSchema>;

const orderDetailWire = orderRowWire.extend({
  result: z.object({
    code: z.string().max(20_000).nullable(),
    comment: z.string().max(20_000).nullable(),
    fileId: id.nullable(),
  }),
  answers: z.array(z.object({ label: z.string().max(200), value: z.string().max(4000) })).max(60),
  /** The lines of the order's timeline the account may read; the line of a rejection carries its reason. */
  events: z.array(z.object({ type: z.string().max(40), message: z.string().max(2000) })).max(500),
  canCancel: z.boolean(),
  cancelUntil: isoDate.nullable(),
});

/**
 * One order with its result.
 *
 * `result` is what a completed order produced (a code, a report, a file); null until there is something. `rejectionReason` is
 * why a rejected order was refused: the text staff or the supplier gave, else the line of the timeline; null when none was given.
 */
export const orderDetailSchema = orderDetailWire.transform((wire) => {
  const { result, events, ...rest } = wire;
  const text = (value: string | null): string | null => (value === null || value.trim() === '' ? null : value);
  const code = text(result.code);
  const comment = text(result.comment);
  const rejected = wire.status === 'rejected';
  const line = events.findLast((event) => event.type === 'rejected')?.message ?? null;
  return {
    ...rowOf(rest),
    answers: rest.answers,
    canCancel: rest.canCancel,
    cancelUntil: rest.cancelUntil,
    result:
      rejected || (code === null && comment === null && result.fileId === null)
        ? null
        : { code, comment, hasFile: result.fileId !== null },
    rejectionReason: rejected ? (code ?? comment ?? text(line)) : null,
  };
});
export type OrderDetail = z.infer<typeof orderDetailSchema>;

/** The answer of placing an order (several orders for a list of IMEIs). */
export const placedSchema = z.object({ orders: z.array(orderRowSchema).min(1).max(100) });

/** The two streams of the notice feed: finished orders, and the notices of the account's inbox. */
export const noticeStream = z.enum(['orders', 'inbox']);
export type NoticeStream = z.infer<typeof noticeStream>;

/** One notice waiting to be sent to a chat. */
export const noticeSchema = z.object({
  stream: noticeStream,
  /** Where the notice stands in its stream; the bot reports the last position it has dealt with. */
  position: z.number().int().positive().safe(),
  telegramUserId: z.number().int().safe(),
  chatId: z.number().int().safe(),
  /** `inbox`: the title and text of the notice, plain text, and the page of the shop it points to. */
  title: z.string().max(300).nullable(),
  body: z.string().max(4000).nullable(),
  link: z.string().max(300).nullable(),
  /** `orders`: the order the notice is about, as the account may read it now. */
  order: orderDetailSchema.nullable(),
});
export type Notice = z.infer<typeof noticeSchema>;

/** The notice feed. */
export const noticeFeedSchema = z.object({ notices: z.array(noticeSchema).max(200) });

/** The error body of the backend (problem+json). */
export const problemSchema = z.object({
  status: z.number().int(),
  code: z.string().max(100),
  detail: z.string().max(2000).optional(),
  errors: z
    .array(z.object({ field: z.string().max(200), code: z.string().max(100), message: z.string().max(500) }))
    .max(100)
    .optional(),
  listedPrice: money.optional(),
  currentPrice: money.optional(),
  /** ALREADY_LINKED: the name of the account the chat is connected to, and of the account of the link. */
  currentAccount: z.string().max(300).optional(),
  newAccount: z.string().max(300).optional(),
});
export type Problem = z.infer<typeof problemSchema>;
