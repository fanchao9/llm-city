// An agent's memory stream: an append-only list of natural-language observations, each stamped with game time.
// This is the raw store only. Importance rating and embeddings are added later (they need the LLM), and
// retrieval scoring lives elsewhere. Nothing here is ever edited or removed.
// Given a file path, every memory is also appended to that file (JSONL) and loaded again on startup.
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
};

// What the caller supplies when recording a memory. Everything else is derived or filled in later.
export type NewMemory = {
  tick: number;
  text: string;
  importance?: number | null;
  embedding?: number[] | null;
};

// One line of the memory file. The id isn't saved, it's handed out again on load.
const StoredMemory = z.object({
  tick: z.number(),
  day: z.number(),
  time: z.string(),
  text: z.string(),
  importance: z.number().nullable(),
  embedding: z.array(z.number()).nullable(),
});

export class MemoryStore {
  private readonly memories: Memory[] = [];
  private nextId = 1;
  // The world clock restarts at tick 0 every run. This pushes new memories past the saved ones, so old
  // memories always count as older than new ones.
  private offset = 0;

  constructor(private file: string | null = null) {
    if (file) this.load(file);
  }

  // Stop writing to the file. Used when the world is reset, so a late memory from the old run is dropped.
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
    const { tick, day, time, text, importance, embedding } = memory;
    try {
      appendFileSync(this.file, JSON.stringify({ tick, day, time, text, importance, embedding }) + "\n");
    } catch (e) {
      console.warn(`[memory] could not save to ${this.file}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
