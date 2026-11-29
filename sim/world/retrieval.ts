// Picks the few memories worth recalling for the current situation. Pure math, no LLM here: the caller
// embeds the situation and passes that query vector in. Score = recency + importance + relevance, each
// normalized to 0-1 and weighted, following Park et al. (Generative Agents).
import { MINUTES_PER_DAY } from "./clock";
import type { Memory } from "./memory";

export type RetrievalConfig = {
  weights: { recency: number; importance: number; relevance: number };
  recencyHalfLifeMinutes: number; // recency halves every this many game minutes (1 tick = 1 minute)
  topN: number;
};

export const DEFAULT_RETRIEVAL: RetrievalConfig = {
  weights: { recency: 1, importance: 1, relevance: 1 },
  recencyHalfLifeMinutes: MINUTES_PER_DAY / 2,
  topN: 5,
};

export type ScoredMemory = {
  memory: Memory;
  score: number;
  parts: { recency: number; importance: number; relevance: number };
};

export function recencyScore(ageMinutes: number, halfLifeMinutes: number): number {
  if (ageMinutes <= 0) return 1;
  return 0.5 ** (ageMinutes / halfLifeMinutes);
}

// A missing rating counts as the minimum.
export function importanceScore(importance: number | null): number {
  if (importance === null) return 0;
  const clamped = Math.min(10, Math.max(1, importance));
  return (clamped - 1) / 9;
}

// Cosine similarity clamped to 0-1, so opposite meaning scores no worse than unrelated.
export function relevanceScore(a: number[] | null, b: number[] | null): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  const cosine = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(0, cosine);
}

export function scoreMemory(
  memory: Memory,
  nowTick: number,
  queryEmbedding: number[] | null,
  config: RetrievalConfig = DEFAULT_RETRIEVAL,
): ScoredMemory {
  const parts = {
    recency: recencyScore(nowTick - memory.tick, config.recencyHalfLifeMinutes),
    importance: importanceScore(memory.importance),
    relevance: relevanceScore(memory.embedding, queryEmbedding),
  };
  const { weights } = config;
  const score =
    weights.recency * parts.recency + weights.importance * parts.importance + weights.relevance * parts.relevance;
  return { memory, score, parts };
}

// The top-N memories for the current situation, highest score first.
export function retrieve(
  memories: Memory[],
  nowTick: number,
  queryEmbedding: number[] | null,
  config: RetrievalConfig = DEFAULT_RETRIEVAL,
): ScoredMemory[] {
  return memories
    .map((memory) => scoreMemory(memory, nowTick, queryEmbedding, config))
    .sort((a, b) => b.score - a.score)
    .slice(0, config.topN);
}
