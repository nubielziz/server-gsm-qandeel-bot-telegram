// Every message the bot shows, as pure functions from data to text and buttons. All texts of the bot are in this file.
// Values that come from outside this program (names, results, reasons) only enter a message through the `html` template,
// which escapes them.
import { type InlineButton, type InlineKeyboard, type SafeHtml, html, joinHtml, truncate } from '@gsm-bots/shared';
import type {
  Account,
  Category,
  ConsentPurpose,
  OrderDetail,
  OrderRow,
  OrderStatus,
  Quote,
  ServiceDetail,
  ServiceField,
  ServiceRow,
} from '../backend/schemas';
import { type Action, encode } from './callbacks';
import { matchingOptions } from './fields';
import { shopUrl } from './links';
import { formatMoney, toUnits } from './money';
import type { OrderDraft } from './state';

/** A message ready to send. */
export interface Screen {
  readonly html: string;
  readonly keyboard?: InlineKeyboard;
}

/** Rows shown on one page of a list. */
export const PAGE_SIZE = 8;
/** Options of a select field shown on one page. */
export const OPTION_PAGE_SIZE = 8;
/** The most characters of an order result put into one message. */
const MAX_RESULT_LENGTH = 3000;

const button = (text: string, action: Action): InlineButton => ({
  text: truncate(text, 60),
  callback_data: encode(action),
});
const link = (text: string, url: string): InlineButton => ({ text, url });
const screen = (body: SafeHtml, keyboard?: InlineKeyboard): Screen => ({
  html: body.html,
  ...(keyboard ? { keyboard } : {}),
});
const HOME: InlineButton = button('🏠 Menu', { kind: 'menu' });

// A message is written one line a template and joined here, never as one template over several lines of source: the line
// breaks a person sees are then the ones written in this file, whatever a formatter does to the source.
/** An empty line between two parts of a message. */
const BLANK: SafeHtml = html``;

/** A message of several lines. */
function text(...lines: SafeHtml[]): SafeHtml {
  return joinHtml(lines);
}

const STATUS_MARK: Record<OrderStatus, string> = { pending: '🕒', processing: '⚙️', completed: '✅', rejected: '❌' };
const STATUS_WORD: Record<OrderStatus, string> = {
  pending: 'Pending',
  processing: 'In progress',
  completed: 'Completed',
  rejected: 'Rejected',
};

/** `2026-03-01T09:30:00.000Z` as `2026-03-01 09:30 UTC`. */
function when(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** The previous and next buttons of a paged list; a row is left out when there is one page. */
function pager(page: number, total: number, size: number, to: (page: number) => Action): InlineButton[] {
  const pages = Math.max(1, Math.ceil(total / size));
  if (pages <= 1) return [];
  return [
    button(page > 0 ? '◀️' : '·', page > 0 ? to(page - 1) : { kind: 'noop' }),
    button(`${page + 1} / ${pages}`, { kind: 'noop' }),
    button(page < pages - 1 ? '▶️' : '·', page < pages - 1 ? to(page + 1) : { kind: 'noop' }),
  ];
}

/** Shown to a Telegram user who is not connected to an account. */
export function connectScreen(connectUrl: string): Screen {
  return screen(
    text(
      html`<b>Connect your account</b>`,
      BLANK,
      html`This bot works with your shop account. To connect it:`,
      html`1. Press <b>Connect Telegram</b> below and sign in to the shop.`,
      html`2. On the page that opens, press <b>Connect Telegram</b>.`,
      html`3. Telegram opens this chat again and the bot is connected.`,
      BLANK,
      html`The link works once and for ten minutes. Never send it to anyone, and never type your password here: the bot will not ask for it.`,
    ),
    [[link('Connect Telegram', connectUrl)]],
  );
}

/** Shown after a connect link was accepted. */
export function connectedScreen(accountName: string): Screen {
  return screen(
    text(
      html`✅ <b>Connected.</b>`,
      html`This chat is now connected to the account <b>${accountName}</b>. You will get your notices here.`,
      BLANK,
      html`If this was not you, press Disconnect now and change your shop password.`,
    ),
    [[HOME], [button('Disconnect', { kind: 'unlinkAsk' })]],
  );
}

/** A button label of at most 60 characters, cut between whole characters (an emoji is never split). */
function label(words: string): string {
  return [...words].slice(0, 60).join('');
}

/**
 * Asks before a chat that is connected to one account is moved to another (decision 105 of the backend): one tap on someone
 * else's connect link must not take the chat away from its account.
 */
export function moveLinkScreen(currentAccount: string, newAccount: string): Screen {
  return screen(
    text(
      html`⚠️ <b>This chat is already connected</b> to the account <b>${currentAccount}</b>.`,
      html`This link is for the account <b>${newAccount}</b>.`,
      BLANK,
      html`Move this chat only if you made this link yourself in the shop. If someone sent it to you, press Keep.`,
    ),
    [
      [button(label(`Move to ${newAccount}`), { kind: 'linkMove' })],
      [button(label(`Keep ${currentAccount}`), { kind: 'linkKeep' })],
    ],
  );
}

/** Shown when the person kept the chat's connection. */
export function keptLinkScreen(): Screen {
  return screen(html`Nothing changed: this chat stays connected to its account.`, [[HOME]]);
}

/** Shown when a connect link is unknown, used or too old. */
export function linkRefusedScreen(connectUrl: string): Screen {
  return screen(
    html`This connect link is no longer valid. Links work once and for ten minutes. Make a new one in the shop.`,
    [[link('Connect Telegram', connectUrl)]],
  );
}

/** The main menu. */
export function menuScreen(account: Account, shopOrigin: string): Screen {
  const head = text(
    html`<b>${account.name}</b>`,
    html`Balance: <b>${formatMoney(account.wallet.available, account.currency)}</b>`,
  );
  if (!account.canOrder) return shopOnlyScreen(head, shopOrigin);
  return screen(text(head, BLANK, html`What would you like to do?`), [
    [button('🛒 New order', { kind: 'categories', page: 0 }), button('📦 My orders', { kind: 'orders', page: 0 })],
    [button('💰 Balance', { kind: 'balance' }), button('❓ Help', { kind: 'help' })],
  ]);
}

/**
 * What an account sees whose rank orders at the shop's checkout: the chat brings its notices and its balance, and the shop
 * does the rest.
 *
 * @param head the first line (the account and its balance), or nothing
 * @param shopOrigin the origin of the shop
 */
export function shopOnlyScreen(head: SafeHtml | undefined, shopOrigin: string): Screen {
  const note = html`Your account orders in the shop. Here you get your notices and your balance.`;
  return screen(head === undefined ? note : text(head, BLANK, note), [
    [
      link('🛒 Order in the shop', `${shopOrigin}/en/services`),
      link('📦 My orders', `${shopOrigin}/en/account/orders`),
    ],
    [button('💰 Balance', { kind: 'balance' }), button('❓ Help', { kind: 'help' })],
  ]);
}

/** The balance. */
export function balanceScreen(account: Account, walletUrl: string): Screen {
  const lines = [
    html`<b>Balance</b>`,
    html`Available: <b>${formatMoney(account.wallet.available, account.currency)}</b>`,
    html`On hold for open orders: ${formatMoney(account.wallet.reserved, account.currency)}`,
  ];
  if (account.wallet.creditLimit !== null) {
    lines.push(html`Credit limit: ${formatMoney(account.wallet.creditLimit, account.currency)}`);
  }
  if (account.wallet.frozen) lines.push(html`⚠️ The balance is frozen. Contact support.`);
  return screen(joinHtml(lines), [[link('Add funds in the shop', walletUrl)], [HOME]]);
}

/** The help text. */
export function helpScreen(shopUrl: string, voice = false): Screen {
  return screen(
    text(
      html`<b>Help</b>`,
      BLANK,
      html`/menu - the main menu`,
      html`/order - place a new order`,
      html`/orders - your latest orders`,
      html`/balance - your balance`,
      html`/find <i>words</i> - search the services`,
      html`/cancel - leave the order you are filling in`,
      html`/unlink - disconnect this chat from your account`,
      BLANK,
      html`Send an IMEI or an order number at any time to find that order.`,
      ...(voice
        ? [
            BLANK,
            html`🎙 Send a short voice note in English or Arabic to search the services by voice, for example “iPhone 14 T-Mobile unlock”. /find also understands a sentence in either language.`,
            html`<i>${TEXT.voiceNotice}</i>`,
          ]
        : []),
      BLANK,
      html`The bot never asks for your password or a code from your email.`,
    ),
    [[link('Open the shop', shopUrl)], [HOME]],
  );
}

/** One line of an order list. */
function orderLine(order: OrderRow): string {
  const input = order.input === null ? '' : ` · ${truncate(order.input.split('\n')[0] ?? '', 18)}`;
  return `${STATUS_MARK[order.status]} #${order.id}${input} · ${truncate(order.service.name, 24)}`;
}

/** A page of the account's orders. */
export function ordersScreen(rows: readonly OrderRow[], total: number, page: number, title = 'Your orders'): Screen {
  if (rows.length === 0) {
    const none = title === 'Your orders' ? 'No orders here yet.' : 'No orders found.';
    return screen(text(html`<b>${title}</b>`, BLANK, html`${none}`), [
      [button('🛒 New order', { kind: 'categories', page: 0 })],
      [HOME],
    ]);
  }
  const keyboard: InlineButton[][] = rows.map((order) => [
    button(orderLine(order), { kind: 'order', orderId: order.id }),
  ]);
  const nav = pager(page, total, PAGE_SIZE, (to) => ({ kind: 'orders', page: to }));
  if (nav.length > 0) keyboard.push(nav);
  keyboard.push([HOME]);
  return screen(text(html`<b>${title}</b> (${total})`, html`Press an order to open it.`), keyboard);
}

/** The body of an order: used by the order page and by the notice of a finished order. */
function orderBody(order: OrderDetail): SafeHtml {
  const lines: SafeHtml[] = [
    html`${STATUS_MARK[order.status]} <b>Order #${order.id}</b> · ${STATUS_WORD[order.status]}`,
    html`Service: ${order.service.name}`,
  ];
  if (order.answers.length > 0) {
    for (const answer of order.answers.slice(0, 12)) {
      lines.push(html`${answer.label}: <code>${truncate(answer.value, 300)}</code>`);
    }
  } else if (order.input !== null) {
    lines.push(html`Input: <code>${truncate(order.input, 300)}</code>`);
  }
  if (order.quantity > 1) lines.push(html`Quantity: ${order.quantity}`);
  lines.push(html`Price: ${formatMoney(order.totalPrice, order.currency)}`);
  lines.push(html`Placed: ${when(order.createdAt)}`);
  if (order.completedAt !== null) lines.push(html`Finished: ${when(order.completedAt)}`);

  if (order.status === 'completed' && order.result !== null) {
    const produced = [order.result.code, order.result.comment]
      .filter((part): part is string => part !== null && part !== '')
      .join('\n');
    if (produced !== '') {
      lines.push(BLANK, html`<b>Result</b>`, html`<pre>${truncate(produced, MAX_RESULT_LENGTH)}</pre>`);
      if (produced.length > MAX_RESULT_LENGTH)
        lines.push(html`The result is longer than one message. Open the order in the shop to read all of it.`);
    }
    if (order.result.hasFile) lines.push(html`📎 This order has a file. Download it from the order page in the shop.`);
  }
  if (order.status === 'rejected') {
    lines.push(BLANK);
    if (order.rejectionReason === null || order.rejectionReason === '') {
      lines.push(html`This order could not be completed.`);
    } else {
      lines.push(html`<b>Reason</b>`, html`${truncate(order.rejectionReason, 1000)}`);
    }
  }
  return joinHtml(lines);
}

/** One order with its result. */
export function orderScreen(order: OrderDetail): Screen {
  const keyboard: InlineButton[][] = [];
  if (order.canCancel) keyboard.push([button('Cancel this order', { kind: 'cancelAsk', orderId: order.id })]);
  keyboard.push([button('📦 My orders', { kind: 'orders', page: 0 }), HOME]);
  return screen(orderBody(order), keyboard);
}

/** The notice of an order that finished (sent by the bot, not asked for). */
export function orderNoticeScreen(order: OrderDetail): Screen {
  return screen(orderBody(order), [[button('Open order', { kind: 'order', orderId: order.id }), HOME]]);
}

/** A notice of the account's inbox (a price change, an announcement, a low balance…). */
export function inboxNoticeScreen(title: string, body: string, url: string | undefined): Screen {
  return screen(
    text(html`🔔 <b>${truncate(title, 200)}</b>`, BLANK, html`${truncate(body, 3200)}`),
    url === undefined ? undefined : [[link('Open in the shop', url)]],
  );
}

/** Asks before cancelling an order. */
export function cancelAskScreen(orderId: number): Screen {
  return screen(text(html`Cancel order <b>#${orderId}</b>?`, html`The amount on hold goes back to your balance.`), [
    [button('Yes, cancel it', { kind: 'cancelDo', orderId }), button('No, keep it', { kind: 'order', orderId })],
  ]);
}

/** A page of the service groups. */
export function categoriesScreen(categories: readonly Category[], page: number): Screen {
  if (categories.length === 0) return screen(html`There are no services to order right now.`, [[HOME]]);
  const shown = categories.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const keyboard: InlineButton[][] = shown.map((category) => [
    button(`${category.name} (${category.serviceCount})`, { kind: 'category', categoryId: category.id, page: 0 }),
  ]);
  const nav = pager(page, categories.length, PAGE_SIZE, (to) => ({ kind: 'categories', page: to }));
  if (nav.length > 0) keyboard.push(nav);
  keyboard.push([HOME]);
  return screen(text(html`<b>New order</b>`, html`Choose a group, or search with /find <i>words</i>.`), keyboard);
}

/** A page of services: of one group, or the results of a search. */
export function servicesScreen(
  title: string,
  rows: readonly ServiceRow[],
  total: number,
  page: number,
  to: ((page: number) => Action) | undefined,
): Screen {
  if (rows.length === 0) {
    return screen(text(html`<b>${title}</b>`, BLANK, html`No services found.`), [
      [button('All groups', { kind: 'categories', page: 0 }), HOME],
    ]);
  }
  const keyboard: InlineButton[][] = rows.map((service) => [
    button(`${truncate(service.name, 38)} · ${formatMoney(service.price, service.currency)}`, {
      kind: 'service',
      serviceId: service.id,
    }),
  ]);
  if (to) {
    const nav = pager(page, total, PAGE_SIZE, to);
    if (nav.length > 0) keyboard.push(nav);
  }
  keyboard.push([button('All groups', { kind: 'categories', page: 0 }), HOME]);
  const head = html`<b>${title}</b> (${total})`;
  return screen(
    to === undefined && total > rows.length
      ? text(head, html`Showing the first ${rows.length} of ${total}. Add a word to narrow the search.`)
      : head,
    keyboard,
  );
}

/** The most services one search answer shows: one message of buttons. */
export const SEARCH_SHOWN = 10;

/**
 * The answer to a search by typed words or by a voice note: the best matches as buttons, best first.
 *
 * @param search `words`: what was typed, or what the speech service heard (text from outside: escaped here like every other
 *   value); `spoken`: true for a voice note; `lookingFor`: what a language model understood the sentence to ask for (also
 *   text from outside); `notice`: add the line that says which outside services read a voice note and search words
 * @param rows the services found, at this account's prices
 */
export function searchScreen(
  search: {
    readonly words: string;
    readonly spoken: boolean;
    readonly lookingFor?: string;
    readonly notice?: boolean;
  },
  rows: readonly ServiceRow[],
): Screen {
  const words = truncate(search.words, 160);
  const heard = search.spoken ? html`🎙 I heard: <b>“${words}”</b>` : html`<b>Services matching “${words}”</b>`;
  const head =
    search.lookingFor === undefined
      ? heard
      : text(heard, html`🔎 Looking for: <b>${truncate(search.lookingFor, 60)}</b>`);
  const notice = search.notice === true ? [BLANK, html`<i>${TEXT.voiceNotice}</i>`] : [];
  const browse = [button('All groups', { kind: 'categories', page: 0 }), HOME];
  if (rows.length === 0) {
    return screen(
      text(
        head,
        BLANK,
        search.spoken
          ? html`No service matched. Say the brand and what you need, for example “Samsung FRP”, or type /find <i>words</i>.`
          : html`No services found. Try fewer or other words.`,
        ...notice,
      ),
      [browse],
    );
  }
  const shown = rows.slice(0, SEARCH_SHOWN);
  const keyboard: InlineButton[][] = shown.map((service) => [
    button(`${truncate(service.name, 38)} · ${formatMoney(service.price, service.currency)}`, {
      kind: 'service',
      serviceId: service.id,
    }),
  ]);
  keyboard.push(browse);
  return screen(
    text(
      head,
      rows.length >= SEARCH_SHOWN
        ? html`The ${shown.length} best matches. Add a word to narrow the search.`
        : html`${shown.length === 1 ? '1 service' : `${shown.length} services`}, best match first.`,
      ...notice,
    ),
    keyboard,
  );
}

/** One service: its price, delivery time and description. */
export function serviceScreen(service: ServiceDetail, shopOrigin: string): Screen {
  const lines: SafeHtml[] = [
    html`<b>${service.name}</b>`,
    html`Group: ${service.category.name}`,
    html`Price: <b>${formatMoney(service.price, service.currency)}</b>`,
  ];
  if (service.deliveryTime !== null && service.deliveryTime !== '') lines.push(html`Delivery: ${service.deliveryTime}`);
  if (service.info !== null && service.info.trim() !== '')
    lines.push(BLANK, html`${truncate(service.info.trim(), 1500)}`);
  const keyboard: InlineButton[][] = [];
  if (service.orderable) {
    keyboard.push([button('🛒 Order this service', { kind: 'buy', serviceId: service.id })]);
  } else {
    lines.push(BLANK, html`This service is ordered in the shop.`);
    keyboard.push([link('Order in the shop', shopUrl(shopOrigin, service.shopPath) ?? `${shopOrigin}/en/services`)]);
  }
  keyboard.push([button('Back to the group', { kind: 'category', categoryId: service.category.id, page: 0 }), HOME]);
  return screen(joinHtml(lines), keyboard);
}

/** The hint of what to type for a field. */
function fieldHint(field: ServiceField, allowBulk: boolean): string {
  switch (field.fieldType) {
    case 'imei':
      return allowBulk && field.isMainInput
        ? 'Send the IMEI (15 digits). For several devices send one IMEI a line: each becomes its own order.'
        : 'Send the IMEI (15 digits). Dial *#06# on the phone to read it.';
    case 'imei_bulk':
      return 'Send the IMEIs, one a line (up to 30).';
    case 'imeisv':
      return 'Send the IMEISV (16 digits).';
    case 'number':
      return 'Send a whole number.';
    case 'select':
      return 'Choose an option below, or type a part of its name to search.';
    case 'textarea':
      return 'Send the text.';
    default:
      return 'Send the value.';
  }
}

/** Asks for the answer of one field of the order form. */
export function fieldScreen(draft: OrderDraft, problem?: string): Screen {
  if (draft.step.type !== 'field') throw new Error('The draft is not at a field.');
  const index = draft.step.index;
  const field = draft.service.fields[index];
  if (field === undefined) throw new Error('The draft points past its fields.');
  const lines: SafeHtml[] = [];
  if (problem !== undefined) lines.push(html`⚠️ ${problem}`, BLANK);
  lines.push(html`<b>${draft.service.name}</b>`);
  lines.push(
    html`Step ${index + 1} of ${draft.service.fields.length}: <b>${field.label}</b>${field.required ? '' : ' (optional)'}`,
  );
  lines.push(html`${fieldHint(field, draft.service.bulkImeis)}`);

  const keyboard: InlineButton[][] = [];
  if (field.fieldType === 'select') {
    const matches = matchingOptions(field.options, draft.step.filter);
    const page = Math.min(draft.step.page, Math.max(0, Math.ceil(matches.length / OPTION_PAGE_SIZE) - 1));
    for (const option of matches.slice(page * OPTION_PAGE_SIZE, (page + 1) * OPTION_PAGE_SIZE)) {
      keyboard.push([button(option.label, { kind: 'option', draft: draft.id, field: index, option: option.index })]);
    }
    const nav = pager(page, matches.length, OPTION_PAGE_SIZE, (to) => ({
      kind: 'optionPage',
      draft: draft.id,
      field: index,
      page: to,
    }));
    if (nav.length > 0) keyboard.push(nav);
    if (draft.step.filter !== undefined) {
      lines.push(html`Options that match “${truncate(draft.step.filter, 40)}”: ${matches.length}`);
    }
  }
  const last: InlineButton[] = [];
  if (!field.required) last.push(button('Skip', { kind: 'skip', draft: draft.id, field: index }));
  last.push(button('✖️ Cancel', { kind: 'abandon' }));
  keyboard.push(last);
  return screen(joinHtml(lines), keyboard);
}

/** Asks how many. */
export function quantityScreen(draft: OrderDraft, problem?: string): Screen {
  const { service } = draft;
  const lines: SafeHtml[] = [];
  if (problem !== undefined) lines.push(html`⚠️ ${problem}`, BLANK);
  lines.push(html`<b>${service.name}</b>`);
  lines.push(
    html`<b>Quantity</b>: send a number from ${service.minQty} to ${service.maxQty}${service.qtyOptions.length > 0 ? ', or choose one below' : ''}.`,
  );
  const keyboard: InlineButton[][] = [];
  const options = service.qtyOptions.slice(0, 12);
  for (let at = 0; at < options.length; at += 4) {
    keyboard.push(
      options
        .slice(at, at + 4)
        .map((quantity) => button(String(quantity), { kind: 'quantity', draft: draft.id, quantity })),
    );
  }
  keyboard.push([button('✖️ Cancel', { kind: 'abandon' })]);
  return screen(joinHtml(lines), keyboard);
}

/** The sentence a buyer accepts for each purpose, in the words of the shop's checkout. */
const CONSENT_TEXT: Record<ConsentPurpose, string> = {
  terms: 'I have read and accept the Terms of service.',
  privacy: 'I have read the Privacy policy.',
  refund_policy: 'I accept the Refund policy.',
  withdrawal_waiver:
    'I want the service to start immediately, and I understand that I lose my right to withdraw once it has started.',
};

/** Whether the balance of a quote covers its total. */
export function covered(quote: Quote): boolean {
  return toUnits(quote.available) >= toUnits(quote.total);
}

/**
 * The summary of an order, with the Confirm button. The amounts are the backend's quote for exactly these answers. When the
 * balance does not cover the total there is no Confirm button; when the order needs the buyer's acceptance, what Confirm
 * accepts is written out above it, with the legal pages one press away.
 *
 * @param draft a draft that holds its quote
 * @param walletUrl where funds are added
 * @param shopOrigin the origin of the shop, for the legal pages
 */
export function confirmScreen(draft: OrderDraft, walletUrl: string, shopOrigin: string): Screen {
  const { service, quote } = draft;
  if (quote === undefined) throw new Error('A summary needs a quote.');
  const lines: SafeHtml[] = [];
  if (draft.note !== undefined) lines.push(html`⚠️ ${draft.note}`, BLANK);
  lines.push(html`<b>Check your order</b>`);
  lines.push(html`Service: <b>${service.name}</b>`);
  for (const field of service.fields) {
    const value = draft.answers[field.key];
    if (value === undefined) continue;
    if (draft.imeis !== undefined && field.isMainInput) {
      lines.push(
        html`${field.label}: ${draft.imeis.length} IMEIs, one order each`,
        html`<code>${truncate(draft.imeis.join('\n'), 800)}</code>`,
      );
    } else {
      lines.push(html`${field.label}: <code>${truncate(value, 300)}</code>`);
    }
  }
  if (draft.quantity > 1) lines.push(html`Quantity: ${draft.quantity}`);
  lines.push(html``);
  if (toUnits(quote.tax) > 0n) {
    lines.push(html`Subtotal: ${formatMoney(quote.subtotal, quote.currency)}`);
    lines.push(html`Tax: ${formatMoney(quote.tax, quote.currency)}`);
  }
  lines.push(html`Total: <b>${formatMoney(quote.total, quote.currency)}</b>`);
  lines.push(html`Your balance: ${formatMoney(quote.available, quote.currency)}`);
  if (!covered(quote)) {
    lines.push(html``);
    lines.push(html`⚠️ Your balance does not cover this order. Add funds in the shop, then order again.`);
    return screen(joinHtml(lines), [
      [link('Add funds in the shop', walletUrl)],
      [button('✖️ Cancel', { kind: 'abandon' })],
    ]);
  }
  const keyboard: InlineButton[][] = [
    [button('✅ Confirm order', { kind: 'confirm', draft: draft.id, nonce: confirmationOf(draft) })],
  ];
  lines.push(html``);
  if (quote.consent !== null) {
    lines.push(html`<b>By pressing Confirm you declare:</b>`);
    for (const purpose of quote.consent.purposes) lines.push(html`• ${CONSENT_TEXT[purpose]}`);
    lines.push(html``);
    const pages = quote.consent.documents.flatMap((document) => {
      const url = shopUrl(shopOrigin, document.path);
      return url === undefined ? [] : [link(`📄 ${truncate(document.title, 40)}`, url)];
    });
    for (let index = 0; index < pages.length; index += 2) keyboard.push(pages.slice(index, index + 2));
  }
  lines.push(html`The amount is taken from your balance when you press Confirm.`);
  keyboard.push([button('✖️ Cancel', { kind: 'abandon' })]);
  return screen(joinHtml(lines), keyboard);
}

/** Shown after an order was placed. */
export function placedScreen(orders: readonly OrderRow[]): Screen {
  const first = orders[0];
  const last = orders.at(-1);
  if (first === undefined || last === undefined) throw new Error('No order was placed.');
  if (orders.length === 1) {
    return screen(
      text(
        html`✅ <b>Order #${first.id} placed.</b>`,
        html`${first.service.name}`,
        html`Charged: ${formatMoney(first.totalPrice, first.currency)}`,
        BLANK,
        html`You will get a message here when it is done.`,
      ),
      [
        [button('Open order', { kind: 'order', orderId: first.id })],
        [button('🛒 New order', { kind: 'categories', page: 0 }), HOME],
      ],
    );
  }
  return screen(
    text(
      html`✅ <b>${orders.length} orders placed.</b>`,
      html`${first.service.name}`,
      html`Order numbers: #${first.id} to #${last.id}`,
      BLANK,
      html`You will get a message here as each one is done.`,
    ),
    [[button('📦 My orders', { kind: 'orders', page: 0 }), HOME]],
  );
}

/** Shown when the balance does not cover an order. */
export function insufficientScreen(available: string, total: string, currency: string, walletUrl: string): Screen {
  return screen(
    text(
      html`Your balance does not cover this order.`,
      html`Needed: <b>${formatMoney(total, currency)}</b>`,
      html`Available: <b>${formatMoney(available, currency)}</b>`,
      BLANK,
      html`Nothing was charged. Add funds in the shop, then order again.`,
    ),
    [[link('Add funds in the shop', walletUrl)], [HOME]],
  );
}

/** The nonce of the summary a draft waits on (empty when it is not at its summary: such a button never matches). */
function confirmationOf(draft: OrderDraft): string {
  return draft.step.type === 'confirm' ? draft.step.nonce : '';
}

/** Shown when nobody knows whether the order was placed (no answer from the backend). */
export function uncertainScreen(draft: OrderDraft): Screen {
  return screen(
    text(
      html`⚠️ <b>I could not confirm that your order was placed.</b>`,
      BLANK,
      html`Press <b>Try again</b>: it is safe, the same order is never placed or charged twice. You can also check My orders first.`,
    ),
    [
      // The same confirmation as the summary: a retry sends the same key, so the order is never placed twice.
      [button('Try again', { kind: 'confirm', draft: draft.id, nonce: confirmationOf(draft) })],
      [button('📦 My orders', { kind: 'orders', page: 0 })],
      [button('✖️ Cancel', { kind: 'abandon' })],
    ],
  );
}

/** Asks before disconnecting. */
export function unlinkAskScreen(): Screen {
  return screen(text(html`Disconnect this chat from your account?`, html`You will stop getting notices here.`), [
    [button('Yes, disconnect', { kind: 'unlinkDo' }), button('No', { kind: 'menu' })],
  ]);
}

/** A plain message with the menu button. */
export function noteScreen(text: string, withMenu = true): Screen {
  return screen(html`${text}`, withMenu ? [[HOME]] : undefined);
}

/** The short fixed texts. */
export const TEXT = {
  disconnected:
    'Disconnected. This chat no longer has access to your account. Connect again from the shop at any time.',
  suspended: 'This account cannot be used right now. Contact support through the shop.',
  failed: 'Something went wrong on our side. Please try again in a moment.',
  tooFast: 'You are sending messages too fast. Wait a few seconds and try again.',
  tooManyOrders: 'You placed many orders in a short time. Wait a little before placing more.',
  tooManyLinks: 'Too many connect attempts. Wait an hour, then make a new link in the shop.',
  privateOnly: 'This bot works in a private chat only.',
  textOnly: 'I can only read text messages here.',
  expired: 'That order form has expired. Start the order again.',
  staleButton: 'That button is no longer active.',
  abandoned: 'The order was not placed.',
  cancelled: 'The order was cancelled and the amount on hold is back in your balance.',
  cannotCancel: 'This order can no longer be cancelled: it is already being worked on.',
  notFound: 'I could not find that.',
  unknown:
    'I did not understand that. Use the menu, /find to search services, or send an IMEI or order number to find an order.',
  working: 'Still working on your order. Wait a few seconds, then press again.',
  findHint: 'Send /find and a word of the service name, for example: /find iphone',
  voiceInOrder:
    'You are filling in an order, so I did not listen to that. Type the answer, or send /cancel to leave the order.',
  voiceTooMany: 'You sent many voice notes in a short time. Type /find and the words instead, or try again later.',
  voiceBusy: 'Voice search is busy right now. Type /find and the words instead, or try again in a minute.',
  voiceFailed: 'I could not listen to that voice note right now. Try again, or type /find and the words.',
  voiceNothing: 'I could not make out any words. Try again in a quiet place, or type /find and the words.',
  voiceNotice:
    'A voice note is turned into text, and that text and the words you type after /find are read by outside AI services (through OpenRouter) to find the service you mean. The shop does not keep the recording or the text.',
} as const;

/**
 * The note for a voice note that is longer than allowed.
 *
 * @param seconds the longest voice note accepted
 */
export function voiceTooLong(seconds: number): string {
  return `Voice notes can be up to ${seconds} seconds. Say only the service you need, for example “Samsung FRP”.`;
}
