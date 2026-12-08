// The order of a search's rows by a rerank model, through OpenRouter.
import { z } from 'zod';
import { type OpenRouterCallOptions, OpenRouterError, openRouterJson } from './openrouter';

/** The most titles one call ranks. */
export const MAX_RERANK_DOCUMENTS = 40;

/** Says which of some titles answer a request best. */
export interface Reranker {
  /**
   * @param query what the person asked for
   * @param documents the titles to rank, at most {@link MAX_RERANK_DOCUMENTS}
   * @param top the most positions wanted
   * @returns the positions of the best titles in `documents`, best first: each a valid position, none twice
   * @throws {OpenRouterError} when the service gave no usable answer
   */
  order(query: string, documents: readonly string[], top: number): Promise<number[]>;
}

/** The settings of {@link OpenRouterReranker}. */
export interface OpenRouterRerankerOptions extends OpenRouterCallOptions {
  /** The rerank model, as OpenRouter names it. */
  readonly model: string;
}

const answerSchema = z.object({
  results: z.array(z.object({ index: z.number().int().min(0), relevance_score: z.number() })).max(MAX_RERANK_DOCUMENTS),
});

/**
 * Asks a rerank model, through OpenRouter (`POST /api/v1/rerank`), to order titles by how well they answer a request.
 *
 * Why: the owner's order ("I also want a rerank model"). The search brings up to forty services the account may order, found
 * by words and by meaning; a rerank model reads the request beside every title and is better than either at putting the one
 * asked for first. What is sent: the request and the titles (service and category names the account already sees); no
 * Telegram id and no account. What comes back is positions in the list that was sent, checked to be exactly that, so the
 * model can reorder the rows and nothing else: it cannot add a service, change a price or choose for the person.
 */
export class OpenRouterReranker implements Reranker {
  constructor(private readonly options: OpenRouterRerankerOptions) {}

  async order(query: string, documents: readonly string[], top: number): Promise<number[]> {
    if (documents.length === 0) return [];
    if (documents.length > MAX_RERANK_DOCUMENTS) throw new OpenRouterError(0, 'too many titles for one call');
    const parsed = answerSchema.safeParse(
      await openRouterJson(this.options, '/rerank', {
        model: this.options.model,
        query,
        documents,
        top_n: Math.max(1, Math.min(top, documents.length)),
      }),
    );
    if (!parsed.success) throw new OpenRouterError(200, 'unusable rerank answer');
    const seen = new Set<number>();
    const order: number[] = [];
    for (const row of [...parsed.data.results].sort((a, b) => b.relevance_score - a.relevance_score)) {
      if (row.index >= documents.length || seen.has(row.index))
        throw new OpenRouterError(200, 'unusable rerank answer');
      seen.add(row.index);
      order.push(row.index);
    }
    if (order.length === 0) throw new OpenRouterError(200, 'unusable rerank answer');
    return order.slice(0, top);
  }
}
