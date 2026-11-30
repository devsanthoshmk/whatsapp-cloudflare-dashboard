/**
 * Vector DB / RAG Retrieval Engine for Cloudflare Workers
 * Supports real semantic embeddings via Workers AI (@cf/baai/bge-base-en-v1.5).
 * Never silently pretends pseudo-hashes are semantic in production.
 */

import type { Env } from '../types.ts';

export interface EmbeddingAdapter {
  name: string;
  isSemantic: boolean;
  generateEmbedding(text: string, env?: Env): Promise<number[]>;
}

export class VectorEngine {
  /**
   * Computes the L2 (Euclidean) norm of a numeric vector.
   */
  static l2Norm(vec: number[]): number {
    let sum = 0;
    for (let i = 0; i < vec.length; i++) {
      sum += vec[i] * vec[i];
    }
    return Math.sqrt(sum);
  }

  /**
   * Normalizes a vector to unit length (L2 norm = 1.0).
   */
  static normalize(vec: number[]): number[] {
    const norm = this.l2Norm(vec);
    if (norm === 0 || Math.abs(norm - 1.0) < 1e-9) {
      return [...vec];
    }
    const inv = 1.0 / norm;
    const normalized = new Array<number>(vec.length);
    for (let i = 0; i < vec.length; i++) {
      normalized[i] = vec[i] * inv;
    }
    return normalized;
  }

  /**
   * Computes the dot product between two vectors.
   */
  static dotProduct(a: number[], b: number[]): number {
    if (a.length !== b.length) {
      throw new Error(`Dimension mismatch in dot product: ${a.length} !== ${b.length}`);
    }
    let dot = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
    }
    return dot;
  }

  /**
   * Computes standard cosine similarity between any two vectors.
   */
  static cosineSimilarity(a: number[], b: number[], areNormalized: boolean = false): number {
    if (a.length !== b.length) {
      throw new Error(`Dimension mismatch: vector A (${a.length}) != vector B (${b.length})`);
    }
    if (areNormalized) {
      return this.dotProduct(a, b);
    }
    const normA = this.l2Norm(a);
    const normB = this.l2Norm(b);
    if (normA === 0 || normB === 0) return 0;
    return this.dotProduct(a, b) / (normA * normB);
  }

  /**
   * Real semantic embedding generator using Workers AI (@cf/baai/bge-base-en-v1.5).
   * If real hardware model is unavailable, strictly fails with explicit error
   * unless allowTestFallback is explicitly true for offline testing.
   */
  static async getEmbedding(
    text: string,
    env?: Env,
    allowTestFallback: boolean = false
  ): Promise<{ vector: number[]; isSemantic: boolean; adapterName: string }> {
    const cleanText = (text || '').trim();

    // 1. Check if Cloudflare Workers AI binding exists
    if ((env as any)?.AI) {
      try {
        const response = await (env as any).AI.run('@cf/baai/bge-base-en-v1.5', { text: [cleanText] });
        if (response?.data?.[0] && Array.isArray(response.data[0])) {
          return {
            vector: this.normalize(response.data[0]),
            isSemantic: true,
            adapterName: 'workers_ai_bge_base'
          };
        }
      } catch (err: any) {
        console.warn('[VectorEngine] Workers AI embedding failed:', err?.message);
      }
    }

    // 2. Reject silently pretending pseudo-hash is semantic in production
    if (!allowTestFallback) {
      throw new Error('NO_SEMANTIC_MODEL_CONFIGURED: Semantic embeddings require Cloudflare Workers AI binding (env.AI). Set allowTestFallback: true for offline testing only.');
    }

    // 3. Explicitly labeled offline test fallback
    return {
      vector: this.generateDeterministicEmbedding(cleanText),
      isSemantic: false,
      adapterName: 'test_deterministic_ngram_hash'
    };
  }

  /**
   * Deterministic embedding vector generator for offline unit testing only.
   */
  static generateDeterministicEmbedding(text: string, dimension: number = 384): number[] {
    const raw = new Array<number>(dimension).fill(0);
    const cleanText = (text || '').trim().toLowerCase();

    let seed = 0x811c9dc5;
    for (let i = 0; i < cleanText.length; i++) {
      const char = cleanText.charCodeAt(i);
      seed ^= char;
      seed = (seed * 0x01000193) >>> 0;

      const bucket = (seed + i) % dimension;
      const weight = ((char % 10) + 1) / 10;
      raw[bucket] += (seed % 2 === 0 ? 1 : -1) * weight;
    }

    const tokens = cleanText.split(/\s+/);
    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t];
      let tokHash = 0;
      for (let c = 0; c < tok.length; c++) {
        tokHash = ((tokHash << 5) - tokHash + tok.charCodeAt(c)) | 0;
      }
      const idx = Math.abs(tokHash) % dimension;
      raw[idx] += 1.5;
    }

    return this.normalize(raw);
  }

  /**
   * Sorts candidate embeddings and returns top-K results with score >= minSimilarity.
   */
  static searchTopK<T>(
    queryVector: number[],
    candidates: Array<{ vector: number[]; isNormalized?: boolean; payload: T }>,
    topK: number = 5,
    minSimilarity: number = 0.5
  ): Array<{ payload: T; similarity: number }> {
    const normQuery = this.normalize(queryVector);
    const scored: Array<{ payload: T; similarity: number }> = [];

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      if (cand.vector.length !== normQuery.length) continue;

      const normCand = cand.isNormalized ? cand.vector : this.normalize(cand.vector);
      const similarity = this.dotProduct(normQuery, normCand);

      if (similarity >= minSimilarity) {
        scored.push({ payload: cand.payload, similarity: Number(similarity.toFixed(4)) });
      }
    }

    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, topK);
  }
}
