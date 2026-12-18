// Run with: npm run test:sim
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MINUTES_PER_DAY, START_MINUTE } from "./clock";
import { MemoryStore } from "./memory";

describe("MemoryStore", () => {
  it("starts empty", () => {
    const store = new MemoryStore();
    assert.equal(store.size, 0);
    assert.deepEqual(store.all(), []);
  });

  it("appends memories oldest first with stable increasing ids", () => {
    const store = new MemoryStore();
    store.add({ tick: 0, text: "woke up" });
    store.add({ tick: 1, text: "smelled bread" });
    store.add({ tick: 2, text: "opened the bakery" });

    const all = store.all();
    assert.equal(store.size, 3);
    assert.deepEqual(
      all.map((m) => m.id),
      [1, 2, 3],
    );
    assert.deepEqual(
      all.map((m) => m.text),
      ["woke up", "smelled bread", "opened the bakery"],
    );
  });

  it("derives day and time from the tick", () => {
    const store = new MemoryStore();
    // The world starts at START_MINUTE on day 1, so tick 0 is that moment.
    const first = store.add({ tick: 0, text: "start" });
    assert.equal(first.day, 1);
    assert.equal(first.time, "05:00");

    const nextDay = store.add({ tick: MINUTES_PER_DAY, text: "a day later" });
    assert.equal(nextDay.day, 2);
    assert.equal(nextDay.time, "05:00");

    const later = store.add({ tick: 90, text: "mid-morning" });
    assert.equal(later.time, "06:30");
    assert.equal(START_MINUTE, 5 * 60); // guards the assumption above
  });

  it("leaves importance and embedding unset until filled in", () => {
    const store = new MemoryStore();
    const memory = store.add({ tick: 0, text: "unrated" });
    assert.equal(memory.importance, null);
    assert.equal(memory.embedding, null);
  });

  it("keeps importance and embedding when supplied", () => {
    const store = new MemoryStore();
    const memory = store.add({ tick: 0, text: "rated", importance: 7, embedding: [0.1, 0.2] });
    assert.equal(memory.importance, 7);
    assert.deepEqual(memory.embedding, [0.1, 0.2]);
  });

  it("marks a memory first-hand by default and keeps a source when given", () => {
    const store = new MemoryStore();
    assert.equal(store.add({ tick: 0, text: "I did this" }).source, null);
    assert.equal(store.add({ tick: 1, text: "Dorrik told me", source: "dorrik" }).source, "dorrik");
  });

  describe("saving to a file", () => {
    function withTempFile(run: (file: string) => void) {
      const dir = mkdtempSync(join(tmpdir(), "llm-city-"));
      try {
        run(join(dir, "nested", "maren.jsonl"));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it("loads back what it saved, including importance and embedding", () => {
      withTempFile((file) => {
        const first = new MemoryStore(file); // also creates the missing folder
        first.add({ tick: 10, text: "opened the bakery", importance: 6, embedding: [0.1, 0.2] });
        first.add({ tick: 20, text: "sold the last loaf" });

        const second = new MemoryStore(file);
        assert.deepEqual(
          second.all().map((m) => [m.id, m.text, m.importance, m.embedding]),
          [
            [1, "opened the bakery", 6, [0.1, 0.2]],
            [2, "sold the last loaf", null, null],
          ],
        );
      });
    });

    it("puts new memories after the loaded ones, even though the world clock restarted", () => {
      withTempFile((file) => {
        const first = new MemoryStore(file);
        first.add({ tick: 500, text: "yesterday" });

        const second = new MemoryStore(file);
        const today = second.add({ tick: 0, text: "today" });
        assert.ok(today.tick > 500, `expected a tick after 500, got ${today.tick}`);
        assert.equal(today.id, 2);
        assert.equal(today.time, "05:00", "time still shows the world clock");
        assert.equal(second.timelineTick(0), today.tick);

        const third = new MemoryStore(file);
        assert.deepEqual(
          third.all().map((m) => m.text),
          ["yesterday", "today"],
        );
        assert.ok(third.timelineTick(0) > today.tick);
      });
    });

    it("round-trips the source, and treats older lines with no source as first-hand", () => {
      withTempFile((file) => {
        const first = new MemoryStore(file);
        first.add({ tick: 10, text: "heard from Dorrik", source: "dorrik" });
        // A line written before gossip existed: no source field at all.
        appendFileSync(file, JSON.stringify({ tick: 20, day: 1, time: "05:20", text: "old line", importance: null, embedding: null }) + "\n");

        const second = new MemoryStore(file);
        assert.deepEqual(
          second.all().map((m) => [m.text, m.source]),
          [
            ["heard from Dorrik", "dorrik"],
            ["old line", null],
          ],
        );
      });
    });

    it("skips lines it cannot read and keeps the rest", () => {
      withTempFile((file) => {
        new MemoryStore(file).add({ tick: 1, text: "good" });
        appendFileSync(file, "this is not json\n");
        appendFileSync(file, JSON.stringify({ tick: "oops", text: 5 }) + "\n");

        const store = new MemoryStore(file);
        assert.deepEqual(
          store.all().map((m) => m.text),
          ["good"],
        );
      });
    });

    it("stops writing after close()", () => {
      withTempFile((file) => {
        const store = new MemoryStore(file);
        store.add({ tick: 1, text: "saved" });
        store.close();
        store.add({ tick: 2, text: "not saved" });

        assert.equal(store.size, 2, "still kept in memory");
        assert.deepEqual(
          new MemoryStore(file).all().map((m) => m.text),
          ["saved"],
        );
      });
    });
  });

  it("returns a copy from all(), so callers cannot mutate the stream", () => {
    const store = new MemoryStore();
    store.add({ tick: 0, text: "only one" });

    const snapshot = store.all();
    snapshot.pop(); // mutate the copy
    assert.equal(store.size, 1);
    assert.equal(store.all().length, 1);
  });
});
