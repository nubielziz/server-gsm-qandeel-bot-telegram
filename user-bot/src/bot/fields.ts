// Checks of what a person types for one field of an order form. These checks only catch slips early (a digit missing from an
// IMEI); the backend checks every order again and its answer is the one that counts.
import type { ServiceField } from '../backend/schemas';

/** The longest answer accepted for any field. */
export const MAX_ANSWER_LENGTH = 2000;
/** The most IMEIs one message may carry for an order of several devices. */
export const MAX_BULK_IMEIS = 100;
/** The most IMEIs an `imei_bulk` field holds inside one order. */
export const MAX_FIELD_IMEIS = 30;

/** The outcome of checking an answer. */
export type FieldCheck =
  | { readonly ok: true; readonly value: string }
  /** Several IMEIs for a single-IMEI field: one order each. */
  | { readonly ok: true; readonly value: string; readonly imeis: readonly string[] }
  | { readonly ok: false; readonly message: string };

/**
 * Tells whether a string is a valid IMEI: 15 digits whose last is the Luhn check digit.
 *
 * @param value the candidate, digits only
 */
export function isImei(value: string): boolean {
  if (!/^\d{15}$/.test(value)) return false;
  let sum = 0;
  for (let index = 0; index < 15; index += 1) {
    let digit = value.charCodeAt(index) - 48;
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/** Splits a message into the IMEI-like items it lists (one a line, or separated by spaces, commas or semicolons). */
function items(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

function checkImeis(text: string, max: number): { readonly imeis: string[] } | { readonly message: string } {
  const list = items(text);
  if (list.length === 0) return { message: 'Send the IMEI: 15 digits.' };
  if (list.length > max) return { message: `That is ${list.length} IMEIs; the most here is ${max}.` };
  const seen = new Set<string>();
  for (const [index, imei] of list.entries()) {
    if (!isImei(imei)) {
      return {
        message:
          list.length === 1
            ? 'That is not a valid IMEI. An IMEI has 15 digits; dial *#06# on the phone to read it.'
            : `Line ${index + 1} is not a valid IMEI (15 digits). Nothing was taken; send the list again.`,
      };
    }
    if (seen.has(imei)) return { message: `IMEI ${imei} is in the list twice. Send each IMEI once.` };
    seen.add(imei);
  }
  return { imeis: list };
}

/**
 * Checks an answer typed for a field.
 *
 * @param field the field of the order form
 * @param raw the message text
 * @param allowBulk whether several IMEIs in a single-IMEI main field are taken as one order each
 * @returns the value to send to the backend, or a sentence that says what to fix
 */
export function checkAnswer(field: ServiceField, raw: string, allowBulk: boolean): FieldCheck {
  const text = raw.trim();
  if (text === '') return { ok: false, message: 'Send a value for this field.' };
  if (text.length > MAX_ANSWER_LENGTH) return { ok: false, message: 'That is too long for this field.' };
  // Control characters have no place in an order input; a new line is kept for the fields that take several lines.
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point of this check
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) {
    return { ok: false, message: 'That contains characters this field cannot take.' };
  }
  switch (field.fieldType) {
    case 'imei': {
      const checked = checkImeis(text, allowBulk && field.isMainInput ? MAX_BULK_IMEIS : 1);
      if ('message' in checked) return { ok: false, message: checked.message };
      const first = checked.imeis[0]!;
      return checked.imeis.length === 1 ? { ok: true, value: first } : { ok: true, value: first, imeis: checked.imeis };
    }
    case 'imei_bulk': {
      const checked = checkImeis(text, MAX_FIELD_IMEIS);
      if ('message' in checked) return { ok: false, message: checked.message };
      return { ok: true, value: checked.imeis.join('\n') };
    }
    case 'imeisv':
      return /^\d{16}$/.test(text) ? { ok: true, value: text } : { ok: false, message: 'An IMEISV has 16 digits.' };
    case 'number':
      return /^\d{1,18}$/.test(text) ? { ok: true, value: text } : { ok: false, message: 'Send a whole number.' };
    case 'select': {
      const wanted = text.toLowerCase();
      const exact = field.options.find((option) => option.toLowerCase() === wanted);
      return exact === undefined
        ? { ok: false, message: 'Choose one of the listed options.' }
        : { ok: true, value: exact };
    }
    case 'textarea':
      return { ok: true, value: text };
    case 'text':
    case 'serial':
    case 'iccid':
    case 'eid':
    case 'meid':
    case 'ecid':
    case 'mac_address':
    case 'mi_lock_code':
    case 'box_sn':
      // One line: the exact format of each of these is the backend's to judge.
      return /[\r\n]/.test(text) ? { ok: false, message: 'Send this value on one line.' } : { ok: true, value: text };
  }
}

/**
 * The options of a select field that match what a person typed.
 *
 * @param options the options of the field
 * @param typed the text, or nothing for all options
 * @returns the matching options with their index in the full list
 */
export function matchingOptions(
  options: readonly string[],
  typed: string | undefined,
): ReadonlyArray<{ readonly index: number; readonly label: string }> {
  const all = options.map((label, index) => ({ index, label }));
  if (typed === undefined || typed.trim() === '') return all;
  const wanted = typed.trim().toLowerCase();
  return all.filter((option) => option.label.toLowerCase().includes(wanted));
}
