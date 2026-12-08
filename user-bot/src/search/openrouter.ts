// One JSON call to OpenRouter for the search steps (embeddings, rerank): a timeout, no redirects, a size cap, and a failure
// that never carries the key.
import { redactText } from '@gsm-bots/shared';

/** What a search step needs to call OpenRouter. */
export interface OpenRouterCallOptions {
  /** The OpenRouter API key. Secret: sent only as the `Authorization` header of this one host. */
  readonly apiKey: string;
  readonly timeoutMs: number;
  /** `deny`: only providers that do not keep or train on what they are sent. */
  readonly dataCollection: 'deny' | 'allow';
  readonly fetch?: typeof fetch;
  /** The API's base address; only tests change it. */
  readonly baseUrl?: string;
}

/** A call that did not give a usable answer. `status` is 0 when the service was not reached. */
export class OpenRouterError extends Error {
  constructor(
    readonly status: number,
    /** A short reason safe to log: redacted, and without the key. */
    readonly reason: string,
  ) {
    super(`OpenRouter call failed (${status}).`);
    this.name = 'OpenRouterError';
  }
}

/** The largest answer read: 64 vectors of 3072 numbers written as text stay well under it. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

/**
 * Posts a JSON body to OpenRouter and reads the JSON answer.
 *
 * @param options the key, the timeout and the privacy rule
 * @param path the path under the API's base, such as `/embeddings`
 * @param body the request body; `provider.data_collection` is added here when the rule is `deny`
 * @returns the parsed answer, of unknown shape: the caller checks it
 * @throws {OpenRouterError} when the service is not reached, refuses, answers too much or answers no JSON
 */
export async function openRouterJson(
  options: OpenRouterCallOptions,
  path: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const send = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await send(`${options.baseUrl ?? 'https://openrouter.ai/api/v1'}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        ...body,
        ...(options.dataCollection === 'deny' ? { provider: { data_collection: 'deny' } } : {}),
      }),
      signal: AbortSignal.timeout(options.timeoutMs),
      // The key must never follow a redirect to another host.
      redirect: 'error',
    });
  } catch (error) {
    throw new OpenRouterError(0, error instanceof Error ? error.name : 'network');
  }
  if (Number(response.headers.get('content-length') ?? 0) > MAX_ANSWER_BYTES) {
    throw new OpenRouterError(response.status, 'answer too large');
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw new OpenRouterError(0, error instanceof Error ? error.name : 'network');
  }
  if (text.length > MAX_ANSWER_BYTES) throw new OpenRouterError(response.status, 'answer too large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OpenRouterError(response.status, 'answer is not JSON');
  }
  if (!response.ok) throw new OpenRouterError(response.status, reasonOf(parsed, options.apiKey));
  return parsed;
}

/** The service's own words for a refusal, cut short, redacted and without the key. */
function reasonOf(parsed: unknown, apiKey: string): string {
  const message =
    typeof parsed === 'object' && parsed !== null && 'error' in parsed
      ? (parsed as { error?: { message?: unknown } }).error?.message
      : undefined;
  return typeof message === 'string' ? redactText(message.replaceAll(apiKey, '[key]')).slice(0, 200) : '';
}
