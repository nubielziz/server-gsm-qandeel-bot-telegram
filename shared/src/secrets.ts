// Reading secrets of the environment. A secret named X may be given as X (the value) or as X_FILE (the path of a file that
// holds it, the way container secrets are mounted). Giving both is refused: nobody should have to guess which one wins.
import { readFileSync } from 'node:fs';

/** The environment as the program received it. */
export type Env = Readonly<Record<string, string | undefined>>;

/** Thrown when the configuration cannot be used; its message never holds a secret value. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/**
 * Reads one secret.
 *
 * @param env the environment
 * @param name the name of the variable
 * @returns the value without surrounding white space, or `undefined` when neither form is set
 * @throws {ConfigError} when both `NAME` and `NAME_FILE` are set, the file cannot be read, or the value is empty
 */
export function readSecret(env: Env, name: string): string | undefined {
  const direct = env[name];
  const file = env[`${name}_FILE`];
  if (direct !== undefined && file !== undefined) {
    throw new ConfigError(`Set ${name} or ${name}_FILE, not both.`);
  }
  let value: string | undefined = direct;
  if (file !== undefined) {
    try {
      value = readFileSync(file, 'utf8');
    } catch {
      throw new ConfigError(`${name}_FILE names a file that cannot be read.`);
    }
  }
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') throw new ConfigError(`${name} is empty.`);
  return trimmed;
}

/**
 * Reads one secret that must be present.
 *
 * @param env the environment
 * @param name the name of the variable
 * @returns the value
 * @throws {ConfigError} when it is missing or unusable
 */
export function requireSecret(env: Env, name: string): string {
  const value = readSecret(env, name);
  if (value === undefined) throw new ConfigError(`${name} is required.`);
  return value;
}

/**
 * Compares two secrets without telling, by its timing, where they differ.
 *
 * Why: a webhook secret or a signature is compared on every request an outsider can send.
 *
 * @param given what the caller sent
 * @param expected the true value
 * @returns true when they are the same bytes
 */
export function secretsEqual(given: string, expected: string): boolean {
  // Hashing first gives both sides one length, so the comparison itself cannot leak the length of the secret.
  const a = new Bun.CryptoHasher('sha256').update(given).digest();
  const b = new Bun.CryptoHasher('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}
