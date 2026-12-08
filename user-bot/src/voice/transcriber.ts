// Speech to text for the voice search: one HTTPS call to OpenRouter's transcription route. This file is the only one that holds
// the API key and the only one that sends audio anywhere; nothing it throws or logs holds the key, the audio or the transcript.
import { type Logger, redactText } from '@gsm-bots/shared';
import { z } from 'zod';
import { KEYTERMS } from './keyterms';

/** The most characters of a transcript the bot keeps: a voice note of the allowed length is far shorter. */
export const MAX_TRANSCRIPT_LENGTH = 300;

/** Why a transcription failed. */
export type TranscribeFailure =
  /** No answer in time: the network, or the service is down. */
  | 'unreachable'
  /** The service asked to slow down, or the account is out of credit. */
  | 'limited'
  /** The service refused the request (a wrong key, a model it does not offer, audio it cannot read). */
  | 'refused'
  /** An answer that could not be read. */
  | 'bad_answer';

/** A failed transcription. Its message is fixed text: never the key, the audio or anything the service sent. */
export class TranscribeError extends Error {
  override readonly name = 'TranscribeError';

  constructor(
    readonly failure: TranscribeFailure,
    /** The HTTP status of the service; 0 when it was not reached. */
    readonly status: number,
  ) {
    super(`The speech service did not transcribe the audio (${failure}).`);
  }
}

/** Turns a voice note into text. */
export interface Transcriber {
  /**
   * @param audio the bytes of an OGG/Opus voice note
   * @returns what was said, on one line, at most {@link MAX_TRANSCRIPT_LENGTH} characters; an empty text when nothing was heard
   * @throws {TranscribeError}
   */
  transcribe(audio: Uint8Array): Promise<string>;
}

/** The construction options of {@link OpenRouterTranscriber}. */
export interface OpenRouterTranscriberOptions {
  /** The OpenRouter API key. Secret. */
  readonly apiKey: string;
  /** The model, for example `microsoft/mai-transcribe-2.5`. */
  readonly model: string;
  readonly timeoutMs: number;
  /**
   * `deny` routes only to providers that do not keep or train on what they are sent (OpenRouter's `data_collection`); `allow`
   * lets OpenRouter pick any provider of the model.
   */
  readonly dataCollection: 'deny' | 'allow';
  /** The language of the speech, when it is fixed (`en`, `ar`); absent lets the model hear which it is. */
  readonly language?: string;
  readonly logger: Logger;
  readonly fetch?: typeof fetch;
  /** The API origin and path prefix; only tests change it. */
  readonly baseUrl?: string;
}

const answerSchema = z.object({ text: z.string().max(20_000) });
const errorSchema = z.object({ error: z.object({ message: z.string().max(2_000).optional() }) });

/**
 * Transcribes voice notes through OpenRouter (`POST /api/v1/audio/transcriptions`).
 *
 * Why: the owner chose a hosted speech model (Microsoft MAI-Transcribe 2.5) over one run on the shop's server. What is sent is the
 * audio, the model name, the language (`en`) and a fixed list of trade words that helps the model write brand and tool names
 * (`keyterms.ts`): no Telegram id, no account, no name. Some models refuse a word list; the first such refusal switches the list
 * off for the life of the process and the request is sent once more without it. The answer is text from outside: it is cut,
 * put on one line, and used only as a search query by the caller.
 */
export class OpenRouterTranscriber implements Transcriber {
  private readonly fetchFn: typeof fetch;
  private readonly url: string;
  private readonly logger: Logger;
  /** False after the model refused the word list once. */
  private keyterms = true;

  constructor(private readonly options: OpenRouterTranscriberOptions) {
    this.fetchFn = options.fetch ?? fetch;
    this.url = `${options.baseUrl ?? 'https://openrouter.ai/api/v1'}/audio/transcriptions`;
    this.logger = options.logger.child('voice');
  }

  async transcribe(audio: Uint8Array): Promise<string> {
    const data = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength).toString('base64');
    let response = await this.post(data, this.keyterms);
    if (response.status === 400 && this.keyterms) {
      // A 400 with the word list may be the list itself (not every model takes one): try once without it.
      const plain = await this.post(data, false);
      if (plain.ok) {
        this.keyterms = false;
        this.logger.warn('The speech model refused the word list; it is no longer sent.', {
          reason: await reasonOf(response, this.options.apiKey),
        });
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      response = plain;
    }
    if (!response.ok) {
      const failure: TranscribeFailure =
        response.status === 429 || response.status === 402
          ? 'limited'
          : response.status >= 500
            ? 'unreachable'
            : 'refused';
      // The service's own words say what is wrong with the installation (a key, a model name, a data policy); they are not the person's.
      this.logger.error('The speech service refused a transcription.', {
        status: response.status,
        reason: await reasonOf(response, this.options.apiKey),
      });
      throw new TranscribeError(failure, response.status);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new TranscribeError('bad_answer', response.status);
    }
    const parsed = answerSchema.safeParse(body);
    if (!parsed.success) throw new TranscribeError('bad_answer', response.status);
    return oneLine(parsed.data.text);
  }

  private async post(data: string, withKeyterms: boolean): Promise<Response> {
    try {
      return await this.fetchFn(this.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.options.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.options.model,
          // Telegram voice notes are Opus in an Ogg container.
          input_audio: { data, format: 'ogg' },
          ...(this.options.language === undefined ? {} : { language: this.options.language }),
          ...(withKeyterms ? { keyterms: KEYTERMS } : {}),
          ...(this.options.dataCollection === 'deny' ? { provider: { data_collection: 'deny' } } : {}),
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
        // The key must never follow a redirect to another host.
        redirect: 'error',
      });
    } catch (error) {
      // The error of fetch is not kept: only its name says what happened.
      this.logger.warn('The speech service could not be reached.', {
        kind: error instanceof Error ? error.name : 'network',
      });
      throw new TranscribeError('unreachable', 0);
    }
  }
}

/**
 * The service's short explanation of a refusal, for the log: redacted and cut. Never thrown and never shown to a person.
 *
 * @param apiKey removed from the text, should the service ever repeat it
 */
async function reasonOf(response: Response, apiKey: string): Promise<string> {
  try {
    const parsed = errorSchema.safeParse(await response.clone().json());
    if (!parsed.success) return '';
    return redactText((parsed.data.error.message ?? '').replaceAll(apiKey, '[key]')).slice(0, 200);
  } catch {
    return '';
  }
}

/**
 * Puts a transcript on one line and cuts it.
 *
 * @param text what the speech service answered
 * @returns the text without control characters, with single spaces, at most {@link MAX_TRANSCRIPT_LENGTH} characters
 */
export function oneLine(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TRANSCRIPT_LENGTH)
    .trim();
}
