// An agent's memory stream: an append-only list of plain-text observations, each stamped with game time.
// This is just the store. Rating, embedding (both need the LLM) and retrieval scoring live elsewhere.
// Memories are never edited or removed. Given a file path, each one is also appended to a JSONL file and
// loaded again on startup.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { timeAtTick } from "./clock";

export type Memory = {
  id: number;
  tick: number;
  day: number;
  time: string;
  text: string;
  importance: number | null;
  embedding: number[] | null;
  // Who the news came from, by agent id, when it's second-hand. null for things the agent saw or did itself.
  source: string | null;
};

// What the caller provides when adding a memory. The rest is derived or filled in later.
export type NewMemory = {
  tick: number;
  text: string;
  importance?: number | null;
  embedding?: number[] | null;
  source?: string | null;
};

// One line of the memory file. The id isn't saved, it's handed out again on load.
// source is optional on load so files written before gossip still parse (older lines have no source).
const StoredMemory = z.object({
  tick: z.number(),
  day: z.number(),
  time: z.string(),
  text: z.string(),
  importance: z.number().nullable(),
  embedding: z.array(z.number()).nullable(),
  source: z.string().nullable().default(null),
});

export class MemoryStore {
  private readonly memories: Memory[] = [];
  private nextId = 1;
  // The world clock restarts at tick 0 every run, so this shifts new memories past the saved ones. That way
  // old memories always count as older.
  private offset = 0;

  constructor(private file: string | null = null) {
    if (file) this.load(file);
  }

  // Stop writing to the file. Called on reset, so a late memory from the old run doesn't get saved.
  close(): void {
    this.file = null;
  }

  // A world tick converted to this store's timeline. Pass it to retrieve() as "now".
  timelineTick(worldTick: number): number {
    return worldTick + this.offset;
  }

  // Record one observation (entry.tick is the world tick) and return the stored memory.
  add(entry: NewMemory): Memory {
    const { day, text: time } = timeAtTick(entry.tick);
    const memory: Memory = {
      id: this.nextId++,
      tick: entry.tick + this.offset,
      day,
      time,
      text: entry.text,
      importance: entry.importance ?? null,
      embedding: entry.embedding ?? null,
      source: entry.source ?? null,
    };
    this.memories.push(memory);
    this.save(memory);
    return memory;
  }

  // All memories, oldest first. A copy, so callers can't mutate the stream.
  all(): Memory[] {
    return [...this.memories];
  }

  get size(): number {
    return this.memories.length;
  }

  private load(file: string): void {
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) return;

    let skipped = 0;
    let lastTick = -1;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let parsed: ReturnType<typeof StoredMemory.safeParse>;
      try {
        parsed = StoredMemory.safeParse(JSON.parse(line));
      } catch {
        skipped++;
        continue;
      }
      if (!parsed.success) {
        skipped++;
        continue;
      }
      this.memories.push({ id: this.nextId++, ...parsed.data });
      lastTick = Math.max(lastTick, parsed.data.tick);
    }
    if (skipped > 0) console.warn(`[memory] ${file}: skipped ${skipped} unreadable line(s)`);
    this.offset = lastTick + 1;
  }

  // A failed write should not stop the sim, the memory just won't survive a restart.
  private save(memory: Memory): void {
    if (!this.file) return;
    const { tick, day, time, text, importance, embedding, source } = memory;
    try {
      appendFileSync(this.file, JSON.stringify({ tick, day, time, text, importance, embedding, source }) + "\n");
    } catch (e) {
      console.warn(`[memory] could not save to ${this.file}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
