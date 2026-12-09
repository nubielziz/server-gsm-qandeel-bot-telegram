// The data of the inline buttons. Telegram returns it verbatim when a button is pressed, and anyone can send any data to a
// bot, so it is parsed here into a closed set of actions with checked numbers. It never carries a price, an account or
// anything that is trusted: an id in it is only a request, which the backend answers for the connected account alone.

/** A press the bot understands. */
export type Action =
  | {
      readonly kind:
        'menu' | 'balance' | 'help' | 'unlinkAsk' | 'unlinkDo' | 'linkMove' | 'linkKeep' | 'abandon' | 'noop';
    }
  | { readonly kind: 'orders'; readonly page: number }
  | { readonly kind: 'order' | 'cancelAsk' | 'cancelDo'; readonly orderId: number }
  | { readonly kind: 'categories'; readonly page: number }
  | { readonly kind: 'category'; readonly categoryId: number; readonly page: number }
  | { readonly kind: 'service' | 'buy'; readonly serviceId: number }
  | { readonly kind: 'option'; readonly draft: string; readonly field: number; readonly option: number }
  | { readonly kind: 'optionPage'; readonly draft: string; readonly field: number; readonly page: number }
  | { readonly kind: 'skip'; readonly draft: string; readonly field: number }
  | { readonly kind: 'quantity'; readonly draft: string; readonly quantity: number }
  /** `nonce` is the confirmation of one summary: a summary that a newer one replaced cannot confirm the newer one's price. */
  | { readonly kind: 'confirm'; readonly draft: string; readonly nonce: string };

const SIMPLE = {
  menu: 'm',
  balance: 'b',
  help: 'h',
  unlinkAsk: 'ul',
  unlinkDo: 'uly',
  linkMove: 'lm',
  linkKeep: 'lk',
  abandon: 'x',
  noop: '-',
} as const;

/**
 * Writes an action as button data (at most 64 bytes; the longest, a confirmation, is 44).
 *
 * @param action the action
 * @returns the data
 */
export function encode(action: Action): string {
  switch (action.kind) {
    case 'menu':
    case 'balance':
    case 'help':
    case 'unlinkAsk':
    case 'unlinkDo':
    case 'linkMove':
    case 'linkKeep':
    case 'abandon':
    case 'noop':
      return SIMPLE[action.kind];
    case 'orders':
      return `os:${action.page}`;
    case 'order':
      return `o:${action.orderId}`;
    case 'cancelAsk':
      return `ca:${action.orderId}`;
    case 'cancelDo':
      return `cd:${action.orderId}`;
    case 'categories':
      return `cs:${action.page}`;
    case 'category':
      return `c:${action.categoryId}:${action.page}`;
    case 'service':
      return `s:${action.serviceId}`;
    case 'buy':
      return `buy:${action.serviceId}`;
    case 'option':
      return `op:${action.draft}:${action.field}:${action.option}`;
    case 'optionPage':
      return `og:${action.draft}:${action.field}:${action.page}`;
    case 'skip':
      return `sk:${action.draft}:${action.field}`;
    case 'quantity':
      return `q:${action.draft}:${action.quantity}`;
    case 'confirm':
      return `ok:${action.draft}:${action.nonce}`;
  }
}

/** A whole number from 0 up to nine digits, without a sign or leading zeros. */
function count(text: string | undefined): number | undefined {
  return text !== undefined && /^(0|[1-9]\d{0,8})$/.test(text) ? Number(text) : undefined;
}

/** A database id: a positive whole number of at most fifteen digits. */
function id(text: string | undefined): number | undefined {
  return text !== undefined && /^[1-9]\d{0,14}$/.test(text) ? Number(text) : undefined;
}

/** The nonce of one summary's confirmation: 32 hex characters (16 random bytes). */
function nonceOf(text: string | undefined): string | undefined {
  return text !== undefined && /^[0-9a-f]{32}$/.test(text) ? text : undefined;
}

/** The short id of an order draft: eight hex characters. */
function draftId(text: string | undefined): string | undefined {
  return text !== undefined && /^[0-9a-f]{8}$/.test(text) ? text : undefined;
}

/**
 * Reads button data.
 *
 * @param data what Telegram sent back
 * @returns the action, or `undefined` for anything this program did not write
 */
export function decode(data: string): Action | undefined {
  for (const [kind, code] of Object.entries(SIMPLE)) {
    if (data === code) return { kind: kind as keyof typeof SIMPLE };
  }
  const parts = data.split(':');
  const [head, a, b, c] = parts;
  if (parts.length > 4) return undefined;
  const none = (...rest: Array<string | undefined>): boolean => rest.every((part) => part === undefined);
  switch (head) {
    case 'os': {
      const page = count(a);
      return page !== undefined && none(b, c) ? { kind: 'orders', page } : undefined;
    }
    case 'o':
    case 'ca':
    case 'cd': {
      const orderId = id(a);
      if (orderId === undefined || !none(b, c)) return undefined;
      return { kind: head === 'o' ? 'order' : head === 'ca' ? 'cancelAsk' : 'cancelDo', orderId };
    }
    case 'cs': {
      const page = count(a);
      return page !== undefined && none(b, c) ? { kind: 'categories', page } : undefined;
    }
    case 'c': {
      const categoryId = id(a);
      const page = count(b);
      return categoryId !== undefined && page !== undefined && none(c)
        ? { kind: 'category', categoryId, page }
        : undefined;
    }
    case 's':
    case 'buy': {
      const serviceId = id(a);
      if (serviceId === undefined || !none(b, c)) return undefined;
      return { kind: head === 's' ? 'service' : 'buy', serviceId };
    }
    case 'op':
    case 'og': {
      const draft = draftId(a);
      const field = count(b);
      const last = count(c);
      if (draft === undefined || field === undefined || last === undefined) return undefined;
      return head === 'op'
        ? { kind: 'option', draft, field, option: last }
        : { kind: 'optionPage', draft, field, page: last };
    }
    case 'sk': {
      const draft = draftId(a);
      const field = count(b);
      return draft !== undefined && field !== undefined && none(c) ? { kind: 'skip', draft, field } : undefined;
    }
    case 'q': {
      const draft = draftId(a);
      const quantity = count(b);
      return draft !== undefined && quantity !== undefined && quantity >= 1 && none(c)
        ? { kind: 'quantity', draft, quantity }
        : undefined;
    }
    case 'ok': {
      const draft = draftId(a);
      const nonce = nonceOf(b);
      return draft !== undefined && nonce !== undefined && none(c) ? { kind: 'confirm', draft, nonce } : undefined;
    }
    default:
      return undefined;
  }
}
