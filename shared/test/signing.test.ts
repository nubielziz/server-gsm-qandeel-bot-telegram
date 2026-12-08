import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { SIGNATURE_HEADER, canonicalText, newNonce, signatureHeader } from '../src';

describe('signing', () => {
  const parts = {
    method: 'post',
    pathAndQuery: '/bot/v1/users/1/orders?x=1',
    body: '{"a":1}',
    timestamp: 1_700_000_000,
    nonce: 'AAAAAAAAAAAAAAAAAAAAAA',
  };
  // The same text the user bot's own copy is pinned to: the two bots sign in one format.
  const text = [
    'v1',
    '1700000000',
    'AAAAAAAAAAAAAAAAAAAAAA',
    'POST',
    '/bot/v1/users/1/orders?x=1',
    '015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862',
  ].join('\n');

  test('the canonical text is fixed, and the header is its HMAC-SHA256 with the key', () => {
    expect(SIGNATURE_HEADER).toBe('x-bot-signature');
    expect(canonicalText(parts)).toBe(text);
    const key = 'k'.repeat(48);
    const mac = createHmac('sha256', key).update(text).digest('hex');
    expect(signatureHeader('admin-bot', key, parts)).toBe(
      `keyId=admin-bot,t=1700000000,n=AAAAAAAAAAAAAAAAAAAAAA,v1=${mac}`,
    );
  });

  test('a change of the body, the path, the time or the key changes the signature', () => {
    const key = 'k'.repeat(48);
    const header = signatureHeader('admin-bot', key, parts);
    expect(signatureHeader('admin-bot', key, { ...parts, body: '{"a":2}' })).not.toBe(header);
    expect(signatureHeader('admin-bot', key, { ...parts, pathAndQuery: '/bot/v1/users/2/orders?x=1' })).not.toBe(
      header,
    );
    expect(signatureHeader('admin-bot', key, { ...parts, timestamp: parts.timestamp + 1 })).not.toBe(header);
    expect(signatureHeader('admin-bot', 'q'.repeat(48), parts)).not.toBe(header);
  });

  test('a nonce is 22 base64url characters and never the same twice', () => {
    const first = newNonce();
    expect(first).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(newNonce()).not.toBe(first);
  });
});
