// Saves an observation to an agent's memory: the LLM rates how important it is, and it gets embedded so it
// can be found later by meaning. Nothing here throws. A memory we couldn't rate or embed is still worth
// keeping, so it's stored with a default importance and/or no embedding.
import { z } from "zod";
import { chatJson } from "../llm/client";
import type { LlmClient } from "../llm/client";
import type { Memory, MemoryStore } from "../world/memory";

// Used when the model can't give a usable rating. Lowish, so unrated memories don't crowd out real ones.
export const DEFAULT_IMPORTANCE = 3;

const ratingSchema = z.object({
  importance: z.number().int().min(1).max(10),
});

function ratingPrompt(text: string) {
  return {
    system:
      "You rate how important a memory is to the person who had it, on a scale of 1 to 10. " +
      "1 is routine and forgettable (brushing teeth, a quiet walk). 10 is life-changing (a death, a betrayal, a wedding). " +
      "Most memories are a 2 or 3. Reply with JSON only.",
    user: `Memory: "${text}"\nHow important is it, 1 to 10?`,
  };
}

// Rate one observation. Returns DEFAULT_IMPORTANCE if the model can't produce a valid number.
export async function rateImportance(client: Pick<LlmClient, "chat">, text: string): Promise<number> {
  const { system, user } = ratingPrompt(text);
  const result = await chatJson(client, ratingSchema, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature: 0,
    maxTokens: 20,
  });
  return result.ok ? result.value.importance : DEFAULT_IMPORTANCE;
}

// Rate and embed an observation, then add it to the store. Never throws.
// Pass `importance` to skip the rating call when we already know how much it matters.
// Pass `source` (an agent id) when the memory is news heard from someone else.
export async function remember(
  client: LlmClient,
  store: MemoryStore,
  tick: number,
  text: string,
  importance?: number,
  source?: string | null,
): Promise<Memory> {
  importance ??= await rateImportance(client, text);

  let embedding: number[] | null = null;
  try {
    [embedding] = await client.embed([text]);
  } catch (e) {
    console.warn(`[memory] could not embed "${text.slice(0, 40)}...": ${e instanceof Error ? e.message : String(e)}`);
  }

  return store.add({ tick, text, importance, embedding, source });
}
