// Asks the LLM what a thinking agent should do at a decision point, checks the answer, and applies it.
// The server pauses the clock while `busy` is true, so the world doesn't move on while we wait.
// If the model can't give a valid answer in two tries, the agent just follows its schedule.
import { join } from "node:path";
import { z } from "zod";
import { DECISION_ACTIONS } from "../protocol";
import type { AgentDecision, CallRecord } from "../protocol";
import { chatJson, toFormat } from "../llm/client";
import type { LlmClient } from "../llm/client";
import { timeAtTick } from "../world/clock";
import { MemoryStore } from "../world/memory";
import { retrieve } from "../world/retrieval";
import type { Agent } from "../world/agents";
import type { World } from "../world/world";
import { buildPrompt } from "./prompt";
import { remember } from "./remember";

export const MAX_SAY_LENGTH = 200;

export const ROUTINE_IMPORTANCE = 2;

// Built per call, because where the agent can go and whether it can speak depend on where it is now.
export function decisionSchema(targets: string[], canSpeak = true) {
  const actions = DECISION_ACTIONS.filter((a) => canSpeak || a !== "speak") as [
    AgentDecision["action"],
    ...AgentDecision["action"][],
  ];
  return z
    .object({
      // "thought" comes first so the model reasons before it picks an action.
      thought: z.string().describe("One short sentence of private reasoning."),
      action: z.enum(actions),
      target: z.enum(["none", ...targets] as [string, ...string[]]).describe('Where to go. Use "none" unless action is move_to.'),
      say: z.string().max(MAX_SAY_LENGTH).describe("What you say out loud. Empty string unless action is speak."),
    })
    // Rules the JSON schema can't express.
    .refine((d) => d.action !== "move_to" || d.target !== "none", {
      message: 'action "move_to" needs a real target place',
    })
    .refine((d) => d.action !== "speak" || d.say.trim().length > 0, {
      message: 'action "speak" needs something to say',
    });
}

// Clear the fields the chosen action doesn't use.
export function normalize(decision: AgentDecision): AgentDecision {
  return {
    thought: decision.thought,
    action: decision.action,
    target: decision.action === "move_to" ? decision.target : "none",
    say: decision.action === "speak" ? decision.say.trim() : "",
  };
}

export const FALLBACK_DECISION: AgentDecision = {
  thought: "(no valid answer from the model)",
  action: "continue",
  target: "none",
  say: "",
};

export class Brain {
  private pending = 0;
  private disposed = false;
  private nextCallId = 1;
  private readonly memories = new Map<string, MemoryStore>();
  // The memory write from each agent's last decision, which runs in the background.
  private readonly pendingMemory = new Map<string, Promise<unknown>>();

  constructor(
    private readonly world: World,
    private readonly client: LlmClient,
    // Called when a decision finishes.
    private readonly onCall: (record: CallRecord) => void,
    // Called when agent state changes outside a step (a decision was applied).
    private readonly onChange: () => void,
    // Folder for saved memories (one file per agent). null keeps them in memory only.
    private readonly memoryDir: string | null = null,
  ) {}

  // True while we're waiting on the model. Don't advance the clock.
  get busy(): boolean {
    return this.pending > 0;
  }

  // Call after every world.step().
  afterStep(): void {
    for (const id of this.world.takeDecisionPoints()) void this.think(id);
  }

  // Drop answers still in flight, e.g. after a reset.
  dispose(): void {
    this.disposed = true;
    for (const store of this.memories.values()) store.close();
  }

  // One memory stream per thinking agent, created on first use. Loads the saved file if there is one.
  memoryOf(agentId: string): MemoryStore {
    let store = this.memories.get(agentId);
    if (!store) {
      store = new MemoryStore(this.memoryDir ? join(this.memoryDir, `${agentId}.jsonl`) : null);
      this.memories.set(agentId, store);
    }
    return store;
  }

  // Resolves when the background memory writes are done. Mostly useful in tests.
  async flushMemories(): Promise<void> {
    await Promise.all(this.pendingMemory.values());
  }

  private async think(agentId: string): Promise<void> {
    const agent = this.world.agent(agentId);
    agent.thinking = true;
    this.pending++;
    try {
      const started = performance.now();
      const time = timeAtTick(this.world.tick);
      const store = this.memoryOf(agentId);

      // Let the last decision's memory finish first, so it can be recalled this time.
      await this.pendingMemory.get(agentId);

      // Recall: embed the current situation and pull the most relevant past memories into the prompt.
      const recalled = await this.recall(store, buildPrompt(this.world, agentId).situation);
      if (this.disposed) return;

      const prompt = buildPrompt(this.world, agentId, recalled);
      const schema = decisionSchema(prompt.targets, prompt.canSpeak);

      const result = await chatJson(this.client, schema, {
        messages: [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        temperature: 0.7,
        maxTokens: 300,
      });
      if (this.disposed) return;

      const source = result.ok ? "llm" : "fallback";
      const decision = result.ok ? normalize(result.value) : FALLBACK_DECISION;
      agent.applyDecision(decision, this.world.tick);

      if (!result.ok) {
        const reason = result.attempts.at(-1)?.error ?? "unknown error";
        console.warn(`[brain] ${agent.spec.name}: no valid decision (${reason}). Carrying on with the routine.`);
      }

      const outcome = this.describeOutcome(decision, source, result.attempts.at(-1)?.error ?? null);
      this.onCall({
        id: this.nextCallId++,
        agentId,
        agentName: agent.spec.name,
        day: time.day,
        time: time.text,
        model: this.client.model,
        system: prompt.system,
        user: prompt.user,
        schema: toFormat(schema),
        attempts: result.attempts,
        source,
        decision,
        outcome,
        durationMs: Math.round(performance.now() - started),
        recalled,
      });

      // A fallback isn't a real choice, so it isn't worth remembering.
      if (source === "llm") {
        // Doing the routine is rarely interesting, so skip the model call that rates it.
        const importance = decision.action === "continue" ? ROUTINE_IMPORTANCE : undefined;
        this.rememberInBackground(agentId, this.observationText(agent.spec.name, time.text, decision), importance);
        if (decision.action === "speak") this.tellListeners(agent, decision.say, time.text);
      }
    } catch (e) {
      console.error(`[brain] decision for ${agentId} crashed:`, e);
    } finally {
      this.pending--;
      agent.thinking = false;
      if (!this.disposed) this.onChange();
    }
  }

  // Rating and embedding take a couple of model calls. They run after the decision is applied, so the
  // clock doesn't wait for them.
  // Writes for one agent run one after another, so none gets lost or overtaken.
  private rememberInBackground(agentId: string, text: string, importance?: number): void {
    const store = this.memoryOf(agentId);
    const tick = this.world.tick;
    const previous = this.pendingMemory.get(agentId) ?? Promise.resolve();
    const task: Promise<unknown> = previous
      .then(() => remember(this.client, store, tick, text, importance))
      .catch((e) => console.warn(`[brain] could not remember: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        if (this.pendingMemory.get(agentId) === task) this.pendingMemory.delete(agentId);
      });
    this.pendingMemory.set(agentId, task);
  }

  // Thinking agents on the same tile hear what the speaker said, and remember it.
  private tellListeners(speaker: Agent, say: string, time: string): void {
    for (const other of this.world.agents) {
      if (other === speaker || !this.world.thinkingIds.has(other.spec.id)) continue;
      if (other.x !== speaker.x || other.y !== speaker.y) continue;
      this.rememberInBackground(other.spec.id, `At ${time}, ${speaker.spec.name} said to you: "${say}"`);
    }
  }

  // Embed the situation and return the texts of the top memories. On any failure, recall nothing rather than
  // block the decision; the agent then acts as it did before it had memory.
  private async recall(store: MemoryStore, situation: string): Promise<string[]> {
    if (store.size === 0) return [];
    try {
      const [query] = await this.client.embed([situation]);
      const now = store.timelineTick(this.world.tick);
      return retrieve(store.all(), now, query ?? null).map((scored) => scored.memory.text);
    } catch (e) {
      console.warn(`[brain] could not recall memories: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  }

  private observationText(name: string, time: string, decision: AgentDecision): string {
    switch (decision.action) {
      case "move_to":
        return `At ${time}, ${name} decided to head to ${this.world.map.location(decision.target).name}.`;
      case "speak":
        return `At ${time}, ${name} said: "${decision.say}"`;
      default:
        return `At ${time}, ${name} carried on with the routine.`;
    }
  }

  private describeOutcome(decision: AgentDecision, source: "llm" | "fallback", lastError: string | null): string {
    if (source === "fallback") return `Fallback, carries on with routine (${lastError ?? "no answer"})`;
    switch (decision.action) {
      case "move_to":
        return `Heads to ${this.world.map.location(decision.target).name}`;
      case "speak":
        return `Says: "${decision.say}"`;
      default:
        return "Stays and carries on";
    }
  }
}
