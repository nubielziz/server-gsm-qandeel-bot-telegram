// How a bot proves to the backend that a request is its own. Every request is signed with the bot's service key; the key
// itself never travels. The signature covers the time, a nonce used once, the method, the path with its query and the body,
// so a request that somebody recorded cannot be sent again, sent later, or changed.
//
// This is the same format as `user-bot/src/backend/signing.ts` (the user bot keeps its own copy); the tests of both pin the
// same canonical text.
//
// The canonical text, one item per line:
//   v1
//   <unix seconds>
//   <nonce: 22 base64url characters (16 random bytes)>
//   <METHOD in upper case>
//   <path and query exactly as sent, starting with "/">
//   <SHA-256 of the body in hex; of the empty string when there is no body>
//
// The header: X-Bot-Signature: keyId=<id>,t=<unix seconds>,n=<nonce>,v1=<HMAC-SHA256 of the text with the key, in hex>
// The backend refuses a time more than 60 seconds off its own and a nonce it has seen.

/** The name of the signature header. */
export const SIGNATURE_HEADER = 'x-bot-signature';

/** What a signature is made from. */
export interface SignedParts {
  readonly method: string;
  /** The path with its query string, as sent. */
  readonly pathAndQuery: string;
  /** The exact body bytes as text; the empty string when the request has none. */
  readonly body: string;
  readonly timestamp: number;
  readonly nonce: string;
}

/**
 * Builds the text that is signed.
 *
 * @param parts the request
 * @returns the canonical text
 */
export function canonicalText(parts: SignedParts): string {
  const bodyHash = new Bun.CryptoHasher('sha256').update(parts.body).digest('hex');
  return ['v1', String(parts.timestamp), parts.nonce, parts.method.toUpperCase(), parts.pathAndQuery, bodyHash].join(
    '\n',
  );
}

/**
 * Makes the value of the signature header.
 *
 * @param keyId which key signs (the backend holds one per bot)
 * @param key the service key
 * @param parts the request
 * @returns `keyId=…,t=…,n=…,v1=…`
 */
export function signatureHeader(keyId: string, key: string, parts: SignedParts): string {
  const mac = new Bun.CryptoHasher('sha256', key).update(canonicalText(parts)).digest('hex');
  return `keyId=${keyId},t=${parts.timestamp},n=${parts.nonce},v1=${mac}`;
}

/** A fresh nonce: 16 random bytes in base64url. */
export function newNonce(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
}
