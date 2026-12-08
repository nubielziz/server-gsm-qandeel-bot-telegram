// Text to vectors through OpenRouter: the names of the services (once, when the index is built) and the sentence of a search.
import { z } from 'zod';
import { type OpenRouterCallOptions, OpenRouterError, openRouterJson } from './openrouter';

/** The most texts one call carries. */
export const EMBED_BATCH = 64;
/** The longest text sent for a vector: a service name or a sentence is far shorter. */
export const MAX_EMBED_TEXT = 400;

/** Turns texts into vectors of one length, each of length 1 (so a dot product is the cosine). */
export interface Embedder {
  /**
   * @param texts at most {@link EMBED_BATCH} texts
   * @param kind what the texts are: a `document` is a service name, a `query` is what a person asked
   * @returns one vector a text, in the order given
   * @throws {OpenRouterError} when the service gave no usable answer
   */
  embed(texts: readonly string[], kind: 'document' | 'query'): Promise<Float32Array[]>;
}

/** The settings of {@link OpenRouterEmbedder}. */
export interface OpenRouterEmbedderOptions extends OpenRouterCallOptions {
  /** The embedding model, as OpenRouter names it. */
  readonly model: string;
  /** The length of the vectors asked for. */
  readonly dimensions: number;
}

const answerSchema = z.object({
  data: z
    .array(z.object({ index: z.number().int().min(0), embedding: z.array(z.number()).min(8).max(8192) }))
    .max(EMBED_BATCH),
});

/**
 * Asks an embedding model, through OpenRouter (`POST /api/v1/embeddings`), for the vectors of some texts.
 *
 * Why: the owner's order: find a service by the meaning of a sentence, in English or Arabic, where its words match no title.
 * What is sent: the texts, the model, the vector length and whether they are documents or a query; no Telegram id and no
 * account. A service name is not personal data; a query is what a person said or typed, so the privacy rule of the voice
 * steps applies here too. The answer is checked number by number: the count, the length of every vector, and that no value
 * is missing or infinite.
 */
export class OpenRouterEmbedder implements Embedder {
  constructor(private readonly options: OpenRouterEmbedderOptions) {}

  async embed(texts: readonly string[], kind: 'document' | 'query'): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    if (texts.length > EMBED_BATCH) throw new OpenRouterError(0, 'too many texts for one call');
    const parsed = answerSchema.safeParse(
      await openRouterJson(this.options, '/embeddings', {
        model: this.options.model,
        input: texts.map((text) => text.slice(0, MAX_EMBED_TEXT)),
        dimensions: this.options.dimensions,
        input_type: kind === 'query' ? 'search_query' : 'search_document',
        encoding_format: 'float',
      }),
    );
    if (!parsed.success || parsed.data.data.length !== texts.length) {
      throw new OpenRouterError(200, 'unusable embeddings answer');
    }
    const rows = [...parsed.data.data].sort((a, b) => a.index - b.index);
    return rows.map((row, at) => {
      if (row.index !== at || row.embedding.length !== this.options.dimensions) {
        throw new OpenRouterError(200, 'unusable embeddings answer');
      }
      return unit(row.embedding);
    });
  }
}

/**
 * Scales a vector to length 1.
 *
 * @param values the numbers of the vector
 * @returns the vector as 32-bit floats, of length 1
 * @throws {OpenRouterError} when a value is not a finite number or the vector is all zeros
 */
export function unit(values: readonly number[]): Float32Array {
  let sum = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) throw new OpenRouterError(200, 'unusable embeddings answer');
    sum += value * value;
  }
  const length = Math.sqrt(sum);
  if (length === 0) throw new OpenRouterError(200, 'unusable embeddings answer');
  const out = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = values[i]! / length;
  return out;
}
