// Text for Telegram's HTML parse mode. Everything that did not come from this program's own source (a service name, an order
// result, a person's name, a reason typed by staff) goes through `escapeHtml` before it is put into a message, so no value can
// add markup or a link of its own.

/**
 * Escapes a value for an HTML message.
 *
 * @param value any text
 * @returns the text with `&`, `<`, `>` and `"` replaced by entities
 */
export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A piece of message text that is already safe HTML. */
export interface SafeHtml {
  readonly html: string;
}

/**
 * Builds a message from a template: the fixed parts are HTML, every interpolated value is escaped.
 *
 * @example
 * html`Order <b>#${id}</b>: ${serviceName}`
 * @returns the safe text; pass `.html` to the API
 */
export function html(parts: TemplateStringsArray, ...values: ReadonlyArray<string | number | SafeHtml>): SafeHtml {
  let out = '';
  parts.forEach((part, index) => {
    out += part;
    if (index < values.length) {
      const value = values[index];
      out += typeof value === 'object' ? value.html : escapeHtml(String(value));
    }
  });
  return { html: out };
}

/**
 * Joins safe pieces with a separator.
 *
 * @param pieces the pieces
 * @param separator plain text between them (a new line by default)
 * @returns one safe piece
 */
export function joinHtml(pieces: ReadonlyArray<SafeHtml>, separator = '\n'): SafeHtml {
  return { html: pieces.map((piece) => piece.html).join(separator) };
}

/** The longest text of one Telegram message. */
export const MAX_MESSAGE_LENGTH = 4096;

/**
 * Cuts a plain value so the message it goes into stays inside Telegram's limit.
 *
 * @param value plain text (not yet escaped)
 * @param max the most characters kept
 * @returns the value, ending in an ellipsis when it was cut
 */
export function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}
