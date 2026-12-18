// Run with: npm run test:sim
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Memory } from "./memory";
import {
  DEFAULT_RETRIEVAL,
  importanceScore,
  recencyScore,
  relevanceScore,
  retrieve,
  scoreMemory,
} from "./retrieval";

function memory(partial: Partial<Memory> & { id: number }): Memory {
  return {
    tick: 0,
    day: 1,
    time: "05:00",
    text: `memory ${partial.id}`,
    importance: null,
    embedding: null,
    source: null,
    ...partial,
  };
}

describe("recencyScore", () => {
  it("is 1 for something happening now", () => {
    assert.equal(recencyScore(0, 100), 1);
    assert.equal(recencyScore(-5, 100), 1); // future/clock skew clamps to 1
  });

  it("is 0.5 after exactly one half-life", () => {
    assert.equal(recencyScore(100, 100), 0.5);
  });

  it("is 0.25 after two half-lives and keeps decaying", () => {
    assert.equal(recencyScore(200, 100), 0.25);
    assert.ok(recencyScore(1000, 100) < 0.01);
  });
});

describe("importanceScore", () => {
  it("maps 1-10 onto 0-1", () => {
    assert.equal(importanceScore(1), 0);
    assert.equal(importanceScore(10), 1);
    assert.ok(Math.abs(importanceScore(5) - 4 / 9) < 1e-9);
  });

  it("treats a missing rating as the minimum", () => {
    assert.equal(importanceScore(null), 0);
  });

  it("clamps out-of-range values", () => {
    assert.equal(importanceScore(0), 0);
    assert.equal(importanceScore(50), 1);
  });
});

describe("relevanceScore", () => {
  it("is 1 for identical direction and 0 for orthogonal", () => {
    assert.equal(relevanceScore([1, 0], [2, 0]), 1); // same direction, different length
    assert.equal(relevanceScore([1, 0], [0, 1]), 0);
  });

  it("clamps opposite vectors to 0 rather than going negative", () => {
    assert.equal(relevanceScore([1, 0], [-1, 0]), 0);
  });

  it("is 0 for null, empty, or mismatched vectors", () => {
    assert.equal(relevanceScore(null, [1, 0]), 0);
    assert.equal(relevanceScore([1, 0], null), 0);
    assert.equal(relevanceScore([], [1, 0]), 0);
    assert.equal(relevanceScore([1, 0], [1, 0, 0]), 0);
  });
});

describe("scoreMemory", () => {
  it("sums the weighted parts", () => {
    const m = memory({ id: 1, tick: 0, importance: 10, embedding: [1, 0] });
    const scored = scoreMemory(m, 0, [1, 0], DEFAULT_RETRIEVAL);
    // recency 1 (now) + importance 1 (max) + relevance 1 (identical), all weight 1.
    assert.equal(scored.parts.recency, 1);
    assert.equal(scored.parts.importance, 1);
    assert.equal(scored.parts.relevance, 1);
    assert.equal(scored.score, 3);
  });

  it("honours custom weights", () => {
    const m = memory({ id: 1, tick: 0, importance: 10, embedding: [1, 0] });
    const config = { ...DEFAULT_RETRIEVAL, weights: { recency: 0, importance: 2, relevance: 0 } };
    const scored = scoreMemory(m, 0, [1, 0], config);
    assert.equal(scored.score, 2); // only importance (1) counts, weighted x2
  });
});

describe("retrieve", () => {
  it("returns the highest-scoring memories first", () => {
    const now = 1000;
    const memories = [
      memory({ id: 1, tick: now, importance: 1, embedding: [0, 1] }), // recent, dull, irrelevant
      memory({ id: 2, tick: 0, importance: 10, embedding: [1, 0] }), // old, important, relevant
      memory({ id: 3, tick: now, importance: 10, embedding: [1, 0] }), // recent, important, relevant
    ];
    const ranked = retrieve(memories, now, [1, 0], DEFAULT_RETRIEVAL);
    assert.deepEqual(
      ranked.map((r) => r.memory.id),
      [3, 2, 1],
    );
  });

  it("caps the result at topN", () => {
    const memories = Array.from({ length: 10 }, (_, i) => memory({ id: i + 1, tick: i }));
    const ranked = retrieve(memories, 100, null, { ...DEFAULT_RETRIEVAL, topN: 3 });
    assert.equal(ranked.length, 3);
  });

  it("works with no query embedding, ranking on recency and importance only", () => {
    const now = 100;
    const memories = [
      memory({ id: 1, tick: 0, importance: 2 }),
      memory({ id: 2, tick: now, importance: 2 }), // most recent wins
    ];
    const ranked = retrieve(memories, now, null, DEFAULT_RETRIEVAL);
    assert.equal(ranked[0].memory.id, 2);
    assert.equal(ranked[0].parts.relevance, 0);
  });
});
