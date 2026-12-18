// Asks the LLM what a thinking agent does at a decision point, checks the answer and applies it.
// The server holds the clock while `busy` is true, so the world waits for the answer.
// Two bad answers in a row and the agent just follows its schedule.
import { join } from "node:path";
import { z } from "zod";
import { DECISION_ACTIONS } from "../protocol";
import type { AgentDecision, CallRecord } from "../protocol";
import { config } from "../config";
import { chatJson, toFormat } from "../llm/client";
import type { LlmClient } from "../llm/client";
import { timeAtTick } from "../world/clock";
import { MemoryStore } from "../world/memory";
import { retrieve } from "../world/retrieval";
import type { Agent } from "../world/agents";
import type { World } from "../world/world";
import { buildPrompt } from "./prompt";
import type { Heard, Line } from "./prompt";
import { remember } from "./remember";

export const MAX_SAY_LENGTH = 200;

export const ROUTINE_IMPORTANCE = 2;

// Built per call: where the agent can go, and which actions it has, depends on the moment.
export function decisionSchema(targets: string[], actions: readonly AgentDecision["action"][] = DECISION_ACTIONS) {
  return z
    .object({
      // thought goes first so the model thinks before it picks an action.
      thought: z.string().describe("One short sentence of private reasoning."),
      action: z.enum([...actions] as [AgentDecision["action"], ...AgentDecision["action"][]]),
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

// "A", "A and B", "A, B and C"
function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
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
  // Each agent's latest background memory write.
  private readonly pendingMemory = new Map<string, Promise<unknown>>();

  constructor(
    private readonly world: World,
    private readonly client: LlmClient,
    // Called when a decision finishes.
    private readonly onCall: (record: CallRecord) => void,
    // Called when something changed outside a step, like a decision being applied.
    private readonly onChange: () => void,
    // Where memories are saved, one file per agent. null keeps them in memory only.
    private readonly memoryDir: string | null = null,
    // The most lines one conversation can have, counting the first. 1 means nobody replies.
    private readonly maxLines: number = config.conversationLines,
  ) {}

  // True while we're waiting on the model. Don't advance the clock.
  get busy(): boolean {
    return this.pending > 0;
  }

  // Call after every world.step().
  afterStep(): void {
    for (const id of this.world.takeDecisionPoints()) void this.think(id);
  }

  // Drop answers still in flight (e.g. after a reset) and stop writing memory files.
  dispose(): void {
    this.disposed = true;
    for (const store of this.memories.values()) store.close();
  }

  // One memory stream per thinking agent, made on first use and loaded from disk if one was saved.
  memoryOf(agentId: string): MemoryStore {
    let store = this.memories.get(agentId);
    if (!store) {
      store = new MemoryStore(this.memoryDir ? join(this.memoryDir, `${agentId}.jsonl`) : null);
      this.memories.set(agentId, store);
    }
    return store;
  }

  // Waits for the background memory writes to finish. Mostly for tests.
  async flushMemories(): Promise<void> {
    await Promise.all(this.pendingMemory.values());
  }

  // Holds the clock (via `pending`) and shows the agent as thinking while a decision is made.
  private async think(agentId: string): Promise<void> {
    const agent = this.world.agent(agentId);
    agent.thinking = true;
    this.pending++;
    try {
      const decision = await this.takeTurn(agentId);
      if (decision?.action === "speak") await this.converse(agent, decision.say);
    } catch (e) {
      console.error(`[brain] decision for ${agentId} crashed:`, e);
    } finally {
      this.pending--;
      agent.thinking = false;
      if (!this.disposed) this.onChange();
    }
  }

  // Thinking agents nearby answer in turn, until someone stays quiet or `maxLines` lines have been spoken.
  private async converse(opener: Agent, firstLine: string): Promise<void> {
    const lastSpoke = new Map<Agent, number>([[opener, 0]]);
    const earlier: Line[] = []; // every line before the latest one
    let speaker = opener;
    let line = firstLine;
    for (let lines = 1; lines < this.maxLines; lines++) {
      // Whoever has gone longest without speaking answers next, so three people take turns.
      const listener = this.nearbyAgents(speaker)
        .filter((a) => this.world.thinkingIds.has(a.spec.id))
        .sort((a, b) => (lastSpoke.get(a) ?? -1) - (lastSpoke.get(b) ?? -1))[0];
      if (!listener) return;

      const reply = await this.reply(listener, { speaker: speaker.spec.name, line, earlier: [...earlier] });
      if (reply?.action !== "speak") return;
      earlier.push({ speaker: speaker.spec.name, line });
      lastSpoke.set(listener, lines);
      speaker = listener;
      line = reply.say;
    }
  }

  private async reply(listener: Agent, heard: Heard): Promise<AgentDecision | null> {
    listener.thinking = true;
    if (!this.disposed) this.onChange(); // show them thinking
    try {
      return await this.takeTurn(listener.spec.id, heard);
    } finally {
      listener.thinking = false;
    }
  }

  // One decision for one agent: recall, ask the model, apply the answer, remember it.
  // `heard` is set when the agent is replying to someone. Returns null if the brain was disposed while waiting.
  private async takeTurn(agentId: string, heard?: Heard): Promise<AgentDecision | null> {
    const agent = this.world.agent(agentId);
    const started = performance.now();
    const time = timeAtTick(this.world.tick);
    const store = this.memoryOf(agentId);

    // Wait for the last memory write, so this decision can recall it.
    await this.pendingMemory.get(agentId);

    // Find the memories that match the current situation.
    const recalled = (await this.recall(store, buildPrompt(this.world, agentId, [], heard).situation))
      // The conversation is already in the prompt, don't list its lines again as memories.
      .filter((text) => !heard || ![heard, ...(heard.earlier ?? [])].some((l) => text.includes(`: "${l.line}"`)));
    if (this.disposed) return null;

    const prompt = buildPrompt(this.world, agentId, recalled, heard);
    const schema = decisionSchema(prompt.targets, prompt.actions);

    const result = await chatJson(this.client, schema, {
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
      temperature: 0.7,
      maxTokens: 300,
    });
    if (this.disposed) return null;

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
    // Tell the UI now (a speech bubble, or a new place to walk to) instead of waiting for the whole conversation.
    this.onChange();

    // A fallback wasn't a real choice, and staying quiet in a conversation isn't worth a memory.
    const stayedQuiet = heard !== undefined && decision.action === "continue";
    if (source === "llm" && !stayedQuiet) {
      // Routine isn't worth a model call to rate.
      const importance = decision.action === "continue" ? ROUTINE_IMPORTANCE : undefined;
      this.rememberInBackground(agentId, this.observationText(agent, time.text, decision), importance);
      if (decision.action === "speak") this.tellListeners(agent, decision.say, time.text);
    }
    return decision;
  }

  // Rating and embedding take a couple of model calls, so they run after the decision is applied and the
  // clock doesn't wait. Writes for one agent go one after another, so none get lost or overtaken.
  // `source` is the agent id the news came from, set only for things the agent heard, not did itself.
  private rememberInBackground(agentId: string, text: string, importance?: number, source?: string | null): void {
    const store = this.memoryOf(agentId);
    const tick = this.world.tick;
    const previous = this.pendingMemory.get(agentId) ?? Promise.resolve();
    const task: Promise<unknown> = previous
      .then(() => remember(this.client, store, tick, text, importance, source))
      .catch((e) => console.warn(`[brain] could not remember: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        if (this.pendingMemory.get(agentId) === task) this.pendingMemory.delete(agentId);
      });
    this.pendingMemory.set(agentId, task);
  }

  // Everyone else standing on the same tile.
  private nearbyAgents(agent: Agent): Agent[] {
    return this.world.agents.filter((a) => a !== agent && a.x === agent.x && a.y === agent.y);
  }

  // Thinking agents nearby hear it and remember it.
  private tellListeners(speaker: Agent, say: string, time: string): void {
    for (const other of this.nearbyAgents(speaker)) {
      if (!this.world.thinkingIds.has(other.spec.id)) continue;
      this.rememberInBackground(other.spec.id, `At ${time}, ${speaker.spec.name} said to you: "${say}"`, undefined, speaker.spec.id);
    }
  }

  // Embed the situation and return the text of the top memories. If anything fails we recall nothing and
  // carry on, so the agent behaves as it did before it had memory.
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

  private observationText(agent: Agent, time: string, decision: AgentDecision): string {
    const name = agent.spec.name;
    switch (decision.action) {
      case "move_to":
        return `At ${time}, ${name} decided to head to ${this.world.map.location(decision.target).name}.`;
      case "speak": {
        const heardBy = this.nearbyAgents(agent).map((a) => a.spec.name);
        const to = heardBy.length > 0 ? ` to ${joinNames(heardBy)}` : "";
        return `At ${time}, ${name} said${to}: "${decision.say}"`;
      }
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
