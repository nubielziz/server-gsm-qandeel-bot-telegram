// Money in the chat. The backend sends amounts as decimal strings with four decimals; the bot never turns one into a floating
// point number. Sums for the order summary are done in whole ten-thousandths.

const SCALE = 10_000n;

/**
 * Turns a wire amount into ten-thousandths.
 *
 * @param amount a string such as `12.5000` or `-3.0000`
 * @returns the amount as a whole number of ten-thousandths
 * @throws {RangeError} when the string is not a wire amount
 */
export function toUnits(amount: string): bigint {
  const match = /^(-?)(\d{1,14})\.(\d{4})$/.exec(amount);
  if (!match) throw new RangeError('Not a money amount.');
  const value = BigInt(match[2]!) * SCALE + BigInt(match[3]!);
  return match[1] === '-' ? -value : value;
}

/**
 * Turns ten-thousandths back into a wire amount.
 *
 * @param units a whole number of ten-thousandths
 * @returns a string with four decimals
 */
export function fromUnits(units: bigint): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  return `${negative ? '-' : ''}${abs / SCALE}.${(abs % SCALE).toString().padStart(4, '0')}`;
}

/**
 * Multiplies a price by a count.
 *
 * @param price the unit price on the wire
 * @param count how many
 * @returns the product on the wire
 */
export function times(price: string, count: number): string {
  if (!Number.isInteger(count) || count < 0) throw new RangeError('Not a count.');
  return fromUnits(toUnits(price) * BigInt(count));
}

/**
 * Writes an amount for a person: at least two decimals, no trailing zeros beyond them, then the currency.
 *
 * @example
 * formatMoney('12.5000', 'USD') // "12.50 USD"
 * formatMoney('0.1250', 'USD') // "0.125 USD"
 */
export function formatMoney(amount: string, currency: string): string {
  const [whole, fraction = '0000'] = amount.split('.');
  const trimmed = fraction.replace(/0{1,2}$/, '');
  return `${whole}.${trimmed.padEnd(2, '0')} ${currency}`;
}
