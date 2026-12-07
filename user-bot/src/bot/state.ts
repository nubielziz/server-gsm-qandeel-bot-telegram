// What the bot remembers between two messages of one person: the order they are filling in. It lives in memory for a quarter
// of an hour and is lost at a restart, which only means the person starts the order again. Nothing here is trusted by the
// backend: the draft is a form, and the order is priced by the backend for the summary and checked again when it is placed.
import type { Quote, ServiceDetail } from '../backend/schemas';

/** Where an order draft stands. */
export type DraftStep =
  /** Waiting for the answer of the field at `index`; `filter` narrows the options of a select field. */
  | { readonly type: 'field'; readonly index: number; readonly filter?: string; readonly page: number }
  | { readonly type: 'quantity' }
  /** Waiting for Confirm. `nonce` names this one confirmation: the idempotency key is made from it. */
  | { readonly type: 'confirm'; readonly nonce: string };

/** An order a person is filling in. */
export interface OrderDraft {
  /** Eight hex characters that tie a button to this draft, so a button of an older draft does nothing. */
  readonly id: string;
  readonly service: ServiceDetail;
  /** The answers so far, by field key. */
  readonly answers: Readonly<Record<string, string>>;
  /** Several IMEIs for the main field: one order each. */
  readonly imeis?: readonly string[];
  readonly quantity: number;
  readonly step: DraftStep;
  /** What the backend said this order costs, read for the summary on screen; absent until the summary. */
  readonly quote?: Quote;
  /** A note shown above the summary (a changed price). */
  readonly note?: string;
}

interface Entry {
  readonly draft: OrderDraft;
  readonly expiresAt: number;
}

const TTL_MS = 15 * 60_000;
const MAX_DRAFTS = 20_000;

/** The drafts of every person, one each. */
export class DraftStore {
  private readonly drafts = new Map<number, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The draft of a person, when they have one that has not run out. */
  get(userId: number): OrderDraft | undefined {
    const entry = this.drafts.get(userId);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.drafts.delete(userId);
      return undefined;
    }
    return entry.draft;
  }

  /** Saves the draft of a person and restarts its quarter of an hour. */
  set(userId: number, draft: OrderDraft): void {
    this.drafts.delete(userId);
    if (this.drafts.size >= MAX_DRAFTS) {
      const oldest = this.drafts.keys().next();
      if (!oldest.done) this.drafts.delete(oldest.value);
    }
    this.drafts.set(userId, { draft, expiresAt: this.now() + TTL_MS });
  }

  /** Forgets the draft of a person. */
  clear(userId: number): void {
    this.drafts.delete(userId);
  }
}

/** Random hex characters from the system's generator. */
export function randomHex(bytes: number): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('hex');
}
