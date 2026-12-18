// Uses a fake LLM, so Ollama isn't needed.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ChatRequest, ChatResult, LlmClient } from "../llm/client";
import { chatJson, SerialQueue } from "../llm/client";
import type { CallRecord } from "../protocol";
import { World } from "../world/world";
import { Brain, decisionSchema, FALLBACK_DECISION, normalize, ROUTINE_IMPORTANCE } from "./brain";
import { buildPrompt } from "./prompt";

// Replies with each answer in turn, then repeats the last one.
class FakeClient implements LlmClient {
  readonly model = "fake";
  requests: ChatRequest[] = [];
  constructor(private readonly answers: (string | Error)[] | ((request: ChatRequest) => string | Error)) {}

  async chat(request: ChatRequest): Promise<ChatResult> {
    const answer =
      typeof this.answers === "function"
        ? this.answers(request)
        : this.answers[Math.min(this.requests.length, this.answers.length - 1)];
    this.requests.push(request);
    if (answer instanceof Error) throw answer;
    return { content: answer, durationMs: 5, promptTokens: 10, completionTokens: 5 };
  }
  embedInputs: string[] = [];
  async embed(texts: string[]): Promise<number[][]> {
    this.embedInputs.push(...texts);
    return texts.map(() => [1, 0]);
  }
}

const decision = (d: object) =>
  JSON.stringify({ thought: "t", action: "continue", target: "none", say: "", ...d });

function runToDecisionPoint(world: World, brain: Brain): void {
  for (let i = 0; i < 24 * 60 && !brain.busy; i++) {
    world.step();
    brain.afterStep();
  }
  assert.ok(brain.busy, "expected a decision point within a day");
  const maren = world.agent("maren");
  const dorrik = world.agent("dorrik");
  dorrik.x = maren.x;
  dorrik.y = maren.y;
}

async function settle(brain: Brain) {
  for (let i = 0; i < 50 && brain.busy; i++) await new Promise((r) => setTimeout(r, 1));
  assert.equal(brain.busy, false, "brain never finished");
}

function setup(
  answers: ConstructorParameters<typeof FakeClient>[0],
  thinkingIds = ["maren"],
  memoryDir: string | null = null,
  maxLines?: number,
) {
  const world = new World({ thinkingIds });
  const records: CallRecord[] = [];
  const changes = { count: 0, thinkingAtEach: [] as string[][] };
  const client = new FakeClient(answers);
  const brain = new Brain(
    world,
    client,
    (r) => records.push(r),
    () => {
      changes.count++;
      changes.thinkingAtEach.push(world.agents.filter((a) => a.thinking).map((a) => a.spec.id));
    },
    memoryDir,
    maxLines,
  );
  return { world, brain, client, records, changes };
}

const rating = (n: number) => JSON.stringify({ importance: n });

// A fake model that tells the three kinds of request apart: rating a memory, replying, and the opening decision.
// Replies come out in order, and the last one repeats.
const scripted = (opener: string, reply: string | string[]) => {
  const replies = [reply].flat();
  let used = 0;
  return (request: ChatRequest) => {
    const text = request.messages.map((m) => m.content).join("\n");
    if (/rate how important/.test(text)) return rating(5);
    if (/just said to you/.test(text)) return replies[Math.min(used++, replies.length - 1)];
    return opener;
  };
};

describe("prompt", () => {
  it("states facts from the world and offers only valid places", () => {
    const world = new World({ thinkingIds: ["maren"] });
    for (let i = 0; i < 3 * 60; i++) world.step();
    const prompt = buildPrompt(world, "maren");
    assert.match(prompt.system, /You are Maren, the baker/);
    assert.match(prompt.user, /You are at Bakery/);
    assert.match(prompt.user, /at 12:00 you go to Tavern/);
    assert.ok(!prompt.targets.includes("bakery"), "current place is not an option");
    assert.ok(prompt.targets.includes("home_maren"));
    assert.ok(!prompt.targets.includes("home_dorrik"), "other people's homes are not an option");
  });

  it("keeps recalled memories and the action menu out of the situation text", () => {
    const world = new World({ thinkingIds: ["maren"] });
    const prompt = buildPrompt(world, "maren", ["An old memory"]);
    assert.match(prompt.user, /What you remember:\n- An old memory/);
    assert.match(prompt.user, /Choose one action/);
    assert.match(prompt.situation, /It is 05:00 on day 1/);
    assert.doesNotMatch(prompt.situation, /old memory|Choose one action|Places you can go/);
  });

  it("only offers speak when someone is here to hear it", () => {
    const world = new World({ thinkingIds: ["maren"] });
    const alone = buildPrompt(world, "maren");
    assert.deepEqual(alone.actions, ["continue", "move_to"]);
    assert.doesNotMatch(alone.user, /- speak:/);

    const maren = world.agent("maren");
    world.agent("dorrik").x = maren.x;
    world.agent("dorrik").y = maren.y;
    const together = buildPrompt(world, "maren");
    assert.deepEqual(together.actions, ["continue", "move_to", "speak"]);
    assert.match(together.user, /- speak:/);
  });

  describe("when replying to someone", () => {
    function talking() {
      const world = new World({ thinkingIds: ["maren", "dorrik"] });
      const maren = world.agent("maren");
      world.agent("dorrik").x = maren.x;
      world.agent("dorrik").y = maren.y;
      return buildPrompt(world, "dorrik", [], { speaker: "Maren", line: "Fresh bread today!" });
    }

    it("shows what was said, in the prompt and in the situation used to find memories", () => {
      const prompt = talking();
      assert.match(prompt.user, /Maren just said to you: "Fresh bread today!"/);
      assert.match(prompt.situation, /Maren just said to you: "Fresh bread today!"/);
    });

    it("only offers reply or stay quiet, not walking away", () => {
      const prompt = talking();
      assert.deepEqual(prompt.actions, ["continue", "speak"]);
      assert.match(prompt.user, /- speak: reply out loud/);
      assert.match(prompt.user, /- continue: say nothing/);
      assert.doesNotMatch(prompt.user, /move_to|Places you can go|routine put you here/);
    });

    it("lists the earlier lines, with the listener's own shown as You", () => {
      const world = new World({ thinkingIds: ["maren", "dorrik"] });
      const prompt = buildPrompt(world, "dorrik", [], {
        speaker: "Maren",
        line: "Two for you?",
        earlier: [
          { speaker: "Maren", line: "Fresh bread!" },
          { speaker: "Dorrik", line: "How much?" },
        ],
      });
      assert.match(prompt.user, /Earlier in this conversation:\n- Maren: "Fresh bread!"\n- You: "How much\?"/);
      assert.match(prompt.user, /Maren just said to you: "Two for you\?"/);
      assert.doesNotMatch(prompt.situation, /Earlier in this conversation/);
    });

    it("has no earlier-lines block for the first reply", () => {
      assert.doesNotMatch(talking().user, /Earlier in this conversation/);
    });

    it("leaves the normal prompt unchanged when nobody spoke", () => {
      const world = new World({ thinkingIds: ["maren"] });
      assert.match(buildPrompt(world, "maren").user, /Places you can go/);
      assert.doesNotMatch(buildPrompt(world, "maren").user, /just said to you/);
    });
  });

  it("lists who is standing here", () => {
    const world = new World({ thinkingIds: ["maren"] });
    const dorrik = world.agent("dorrik");
    const maren = world.agent("maren");
    dorrik.x = maren.x;
    dorrik.y = maren.y;
    assert.match(buildPrompt(world, "maren").user, /Here with you: Dorrik/);
  });
});

describe("decision schema", () => {
  const schema = decisionSchema(["park", "tavern"]);

  it("accepts valid decisions", () => {
    assert.ok(schema.safeParse(JSON.parse(decision({}))).success);
    assert.ok(schema.safeParse(JSON.parse(decision({ action: "move_to", target: "park" }))).success);
    assert.ok(schema.safeParse(JSON.parse(decision({ action: "speak", say: "Hello!" }))).success);
  });

  it("rejects places that are not on the menu", () => {
    assert.equal(schema.safeParse(JSON.parse(decision({ action: "move_to", target: "moon" }))).success, false);
  });

  it("rejects move_to without a target and speak without words", () => {
    assert.equal(schema.safeParse(JSON.parse(decision({ action: "move_to" }))).success, false);
    assert.equal(schema.safeParse(JSON.parse(decision({ action: "speak", say: "  " }))).success, false);
  });

  it("rejects walking away when the agent is only replying", () => {
    const reply = decisionSchema(["park"], ["continue", "speak"]);
    assert.equal(reply.safeParse(JSON.parse(decision({ action: "move_to", target: "park" }))).success, false);
    assert.ok(reply.safeParse(JSON.parse(decision({ action: "speak", say: "Thanks!" }))).success);
  });

  it("rejects speak when nobody is there to hear it", () => {
    const alone = decisionSchema(["park"], ["continue", "move_to"]);
    assert.equal(alone.safeParse(JSON.parse(decision({ action: "speak", say: "Hello?" }))).success, false);
    assert.ok(alone.safeParse(JSON.parse(decision({}))).success);
  });

  it("normalize drops fields that do not belong to the action", () => {
    const d = normalize({ thought: "t", action: "continue", target: "park", say: "hi" });
    assert.equal(d.target, "none");
    assert.equal(d.say, "");
  });
});

describe("chatJson", () => {
  const schema = decisionSchema(["park"]);
  const request = { messages: [{ role: "user" as const, content: "hi" }] };

  it("retries once after invalid output and then succeeds", async () => {
    const client = new FakeClient(["not json", decision({})]);
    const result = await chatJson(client, schema, request);
    assert.equal(result.ok, true);
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0].error, "not valid JSON");
    assert.equal(result.attempts[1].error, null);
  });

  it("gives up after two bad answers without throwing", async () => {
    const client = new FakeClient([decision({ action: "move_to", target: "moon" })]);
    const result = await chatJson(client, schema, request);
    assert.equal(result.ok, false);
    assert.equal(result.attempts.length, 2);
  });

  it("records a network error as a failed attempt", async () => {
    const client = new FakeClient([new Error("connect ECONNREFUSED")]);
    const result = await chatJson(client, schema, request);
    assert.equal(result.ok, false);
    assert.match(result.attempts[0].error ?? "", /ECONNREFUSED/);
  });

  it("sends the JSON schema as the format", async () => {
    const client = new FakeClient([decision({})]);
    await chatJson(client, schema, request);
    const format = client.requests[0].format as { properties: Record<string, unknown> };
    assert.deepEqual(Object.keys(format.properties), ["thought", "action", "target", "say"]);
  });
});

describe("SerialQueue", () => {
  it("runs tasks one at a time, in order, even after a failure", async () => {
    const queue = new SerialQueue();
    const log: string[] = [];
    const task = (name: string, ms: number, fail = false) => async () => {
      log.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, ms));
      log.push(`end ${name}`);
      if (fail) throw new Error(name);
      return name;
    };
    const results = await Promise.allSettled([
      queue.add(task("a", 10, true)),
      queue.add(task("b", 1)),
      queue.add(task("c", 1)),
    ]);
    assert.deepEqual(log, ["start a", "end a", "start b", "end b", "start c", "end c"]);
    assert.deepEqual(results.map((r) => r.status), ["rejected", "fulfilled", "fulfilled"]);
  });
});

describe("brain", () => {
  it("marks the agent as thinking at a decision point, and only that agent", () => {
    const { world, brain } = setup([decision({})]);
    runToDecisionPoint(world, brain);
    assert.equal(world.agent("maren").thinking, true);
    assert.equal(world.agent("dorrik").thinking, false);
    assert.equal(world.agent("maren").walking, false, "she has arrived");
  });

  it("asks the model once for the agent that arrived", async () => {
    const { world, brain, records } = setup([decision({})]);
    runToDecisionPoint(world, brain);
    await settle(brain);
    assert.equal(records.length, 1);
    assert.equal(records[0].agentId, "maren");
  });

  it("never asks when nobody is allowed to think", () => {
    const world = new World();
    for (let i = 0; i < 24 * 60; i++) world.step();
    assert.deepEqual(world.takeDecisionPoints(), []);
  });

  it("asks again at the next scheduled arrival, not for every step", async () => {
    const { world, brain, records } = setup([decision({})]);
    for (let i = 0; i < 24 * 60; i++) {
      world.step();
      brain.afterStep();
      await settle(brain);
    }
    // Maren has 6 scheduled moves after the start, so 6 decisions.
    assert.equal(records.length, 6);
  });

  it("move_to sends the agent elsewhere until the schedule changes", async () => {
    const { world, brain, records } = setup([decision({ action: "move_to", target: "park" })]);
    runToDecisionPoint(world, brain);
    await settle(brain);
    const maren = world.agent("maren");
    assert.equal(records.length, 1);
    assert.equal(records[0].source, "llm");
    assert.match(records[0].outcome, /Heads to Park/);

    while (world.stateMessage({ running: false, speed: 1 }).time !== "11:59") {
      world.step();
      brain.afterStep();
    }
    const park = world.map.location("park");
    assert.deepEqual({ x: maren.x, y: maren.y }, { x: park.x, y: park.y });
    assert.equal(world.takeDecisionPoints().length, 0, "arriving at a chosen place is not a decision point");

    for (let i = 0; i < 60; i++) world.step();
    const tavern = world.map.location("tavern");
    assert.deepEqual({ x: maren.x, y: maren.y }, { x: tavern.x, y: tavern.y });
  });

  it("speak shows a speech bubble that fades", async () => {
    const { world, brain } = setup([decision({ action: "speak", say: "Fresh bread!" })]);
    runToDecisionPoint(world, brain);
    await settle(brain);
    const maren = world.agent("maren");
    assert.equal(maren.state(world.tick).say, "Fresh bread!");
    assert.equal(maren.state(world.tick + 1000).say, null);
  });

  it("falls back to the routine when the model keeps failing", async () => {
    const { world, brain, records } = setup(["garbage"]);
    runToDecisionPoint(world, brain);
    await settle(brain);
    assert.equal(records[0].source, "fallback");
    assert.deepEqual(records[0].decision, FALLBACK_DECISION);
    assert.equal(records[0].attempts.length, 2);
    assert.equal(world.agent("maren").thinking, false);
  });

  it("records exactly what was sent to the model", async () => {
    const { world, brain, client, records } = setup([decision({})]);
    runToDecisionPoint(world, brain);
    await settle(brain);
    assert.equal(records[0].system, client.requests[0].messages[0].content);
    assert.equal(records[0].user, client.requests[0].messages[1].content);
    assert.equal(records[0].model, "fake");
  });

  it("ignores answers that arrive after dispose", async () => {
    const { world, brain, records } = setup([decision({ action: "speak", say: "late" })]);
    runToDecisionPoint(world, brain);
    brain.dispose();
    await settle(brain);
    assert.equal(records.length, 0);
    assert.equal(world.agent("maren").state(world.tick).say, null);
  });

  it("rejects unknown thinking agents", () => {
    assert.throws(() => new World({ thinkingIds: ["nobody"] }), /Unknown thinking agent/);
  });

  it("records a memory of each decision", async () => {
    const { world, brain } = setup([decision({ action: "speak", say: "Fresh bread!" }), rating(6)]);
    runToDecisionPoint(world, brain);
    await settle(brain);
    await brain.flushMemories();
    const memories = brain.memoryOf("maren").all();
    assert.equal(memories.length, 1);
    assert.match(memories[0].text, /Maren said to Dorrik: "Fresh bread!"/);
    assert.equal(memories[0].importance, 6);
  });

  it("does not hold the clock while a memory is being rated", async () => {
    const { world, brain, client } = setup([decision({ action: "speak", say: "Hi" }), rating(5)]);
    const rate = client.chat.bind(client);
    // The first call is the decision, the second is the rating. Make the rating slow.
    client.chat = async (request) => {
      if (client.requests.length > 0) await new Promise((r) => setTimeout(r, 30));
      return rate(request);
    };
    runToDecisionPoint(world, brain);
    await settle(brain);
    assert.equal(brain.busy, false, "decision is done");
    assert.equal(brain.memoryOf("maren").size, 0, "memory is still being rated");
    await brain.flushMemories();
    assert.equal(brain.memoryOf("maren").size, 1);
  });

  it("rates a routine decision without asking the model", async () => {
    const { world, brain, client } = setup([decision({})]);
    runToDecisionPoint(world, brain);
    await settle(brain);
    await brain.flushMemories();
    assert.equal(client.requests.length, 1, "only the decision itself");
    assert.equal(brain.memoryOf("maren").all()[0].importance, ROUTINE_IMPORTANCE);
  });

  it("a thinking listener remembers what it heard", async () => {
    const hello = decision({ action: "speak", say: "Fresh bread!" });
    const { world, brain } = setup(scripted(hello, decision({})), ["maren", "dorrik"]);
    runToDecisionPoint(world, brain);
    await settle(brain);
    await brain.flushMemories();
    const spoken = brain.memoryOf("maren").all()[0];
    assert.match(spoken.text, /Maren said to Dorrik: "Fresh bread!"/);
    assert.equal(spoken.source, null, "what Maren said herself is first-hand");
    const heard = brain.memoryOf("dorrik").all();
    assert.equal(heard.length, 1);
    assert.match(heard[0].text, /Maren said to you: "Fresh bread!"/);
    assert.equal(heard[0].source, "maren", "Dorrik's memory is tagged with who it came from");
  });

  it("nobody else remembers it: not agents without a mind, not agents elsewhere", async () => {
    const { world, brain } = setup([decision({ action: "speak", say: "Fresh bread!" }), rating(5)], ["maren", "ilsa"]);
    runToDecisionPoint(world, brain);
    await settle(brain);
    await brain.flushMemories();
    assert.equal(brain.memoryOf("dorrik").size, 0, "Dorrik is right there but does not think");
    assert.equal(brain.memoryOf("ilsa").size, 0, "Ilsa thinks but is not there");
  });

  it("the speaker's memory names everyone who heard", async () => {
    const { world, brain } = setup([decision({ action: "speak", say: "Hello all" }), rating(3)]);
    runToDecisionPoint(world, brain);
    const maren = world.agent("maren");
    for (const id of ["edda", "ilsa"]) {
      world.agent(id).x = maren.x;
      world.agent(id).y = maren.y;
    }
    await settle(brain);
    await brain.flushMemories();
    assert.match(brain.memoryOf("maren").all()[0].text, /said to Dorrik, Ilsa and Edda: "Hello all"/);
  });

  describe("replies", () => {
    const hello = decision({ action: "speak", say: "Fresh bread!" });
    const both = ["maren", "dorrik"];

    it("a thinking listener answers, and the answer is heard and remembered", async () => {
      const reply = decision({ action: "speak", say: "I'll take two!" });
      const { world, brain, records } = setup(scripted(hello, reply), both, null, 2);
      runToDecisionPoint(world, brain);
      await settle(brain);
      await brain.flushMemories();

      assert.deepEqual(
        records.map((r) => r.agentId),
        ["maren", "dorrik"],
        "a limit of 2 lines allows one reply",
      );
      assert.match(records[1].user, /Maren just said to you: "Fresh bread!"/);
      assert.equal(world.agent("dorrik").state(world.tick).say, "I'll take two!");
      const marenHeard = brain.memoryOf("maren").all().map((m) => m.text);
      assert.ok(marenHeard.some((t) => /Dorrik said to you: "I'll take two!"/.test(t)));
    });

    it("can only reply or stay quiet, and does not see the line twice", async () => {
      const { world, brain, records } = setup(scripted(hello, decision({ action: "speak", say: "Hi" })), both);
      runToDecisionPoint(world, brain);
      await settle(brain);

      const schema = records[1].schema as { properties: { action: { enum: string[] } } };
      assert.deepEqual(schema.properties.action.enum, ["continue", "speak"]);
      assert.deepEqual(records[1].recalled, [], "the line is in the prompt already, not also in the memories");
    });

    it("staying quiet ends it, and is not remembered", async () => {
      const { world, brain, records } = setup(scripted(hello, decision({})), both);
      runToDecisionPoint(world, brain);
      await settle(brain);
      await brain.flushMemories();

      assert.equal(records.length, 2);
      assert.equal(records[1].decision.action, "continue");
      const dorrik = brain.memoryOf("dorrik").all();
      assert.equal(dorrik.length, 1, "only that he heard her");
      assert.match(dorrik[0].text, /said to you/);
      assert.equal(brain.memoryOf("maren").size, 1, "only her own line");
    });

    const speak = (say: string) => decision({ action: "speak", say });

    it("goes back and forth until the line limit", async () => {
      const { world, brain, records } = setup(scripted(hello, speak("Two loaves, please")), both, null, 4);
      runToDecisionPoint(world, brain);
      await settle(brain);
      await brain.flushMemories();

      assert.deepEqual(
        records.map((r) => r.agentId),
        ["maren", "dorrik", "maren", "dorrik"],
      );
      assert.equal(brain.memoryOf("maren").size, 4, "her two lines and the two she heard");
      assert.equal(brain.memoryOf("dorrik").size, 4, "his two lines and the two he heard");
    });

    it("later replies see the conversation so far", async () => {
      const { world, brain, records } = setup(scripted(hello, speak("Two loaves, please")), both, null, 4);
      runToDecisionPoint(world, brain);
      await settle(brain);

      assert.doesNotMatch(records[1].user, /Earlier in this conversation/);
      assert.match(records[2].user, /Earlier in this conversation:\n- You: "Fresh bread!"/);
      assert.match(records[3].user, /- Maren: "Fresh bread!"\n- You: "Two loaves, please"/);
      assert.deepEqual(records[2].recalled, [], "the conversation is not repeated as memories");
    });

    it("ends early when someone stays quiet", async () => {
      const { world, brain, records } = setup(scripted(hello, [speak("Sounds good"), decision({})]), both, null, 6);
      runToDecisionPoint(world, brain);
      await settle(brain);

      assert.deepEqual(
        records.map((r) => [r.agentId, r.decision.action]),
        [
          ["maren", "speak"],
          ["dorrik", "speak"],
          ["maren", "continue"],
        ],
      );
    });

    it("three people take turns instead of two doing all the talking", async () => {
      const { world, brain, records } = setup(scripted(hello, speak("Oh?")), ["maren", "dorrik", "ilsa"], null, 4);
      runToDecisionPoint(world, brain);
      world.agent("ilsa").x = world.agent("maren").x;
      world.agent("ilsa").y = world.agent("maren").y;
      await settle(brain);

      assert.deepEqual(
        records.map((r) => r.agentId),
        ["maren", "dorrik", "ilsa", "maren"],
      );
    });

    it("tells the UI after every line, not just when the conversation is over", async () => {
      const { world, brain, records, changes } = setup(scripted(hello, speak("Two loaves, please")), both, null, 4);
      runToDecisionPoint(world, brain);
      await settle(brain);

      assert.equal(records.length, 4);
      assert.ok(changes.count >= records.length, `expected an update per line, got ${changes.count}`);
      // While Dorrik is working out his answer, he is shown as thinking.
      assert.ok(changes.thinkingAtEach.some((ids) => ids.includes("dorrik")));
    });

    it("a limit of 1 means nobody replies", async () => {
      const { world, brain, records } = setup(scripted(hello, speak("Hi")), both, null, 1);
      runToDecisionPoint(world, brain);
      await settle(brain);
      assert.equal(records.length, 1);
    });

    it("nobody answers when the listener has no mind of their own", async () => {
      const { world, brain, records } = setup(scripted(hello, decision({ action: "speak", say: "Hi" })), ["maren"]);
      runToDecisionPoint(world, brain);
      await settle(brain);
      assert.equal(records.length, 1);
    });
  });

  it("does not remember a fallback", async () => {
    const { world, brain } = setup(["garbage"]);
    runToDecisionPoint(world, brain);
    await settle(brain);
    await brain.flushMemories();
    assert.equal(brain.memoryOf("maren").size, 0);
  });

  it("looks up memories with the situation only, not the action menu", async () => {
    const { world, brain, client } = setup([decision({ action: "speak", say: "Hi" }), rating(5)]);
    runToDecisionPoint(world, brain);
    await settle(brain);
    await brain.flushMemories();
    for (let i = 0; i < 24 * 60 && !brain.busy; i++) {
      world.step();
      brain.afterStep();
    }
    await settle(brain);
    const queries = client.embedInputs.filter((text) => text.startsWith("It is "));
    assert.equal(queries.length, 1);
    assert.match(queries[0], /You are at/);
    assert.doesNotMatch(queries[0], /Choose one action/);
  });

  it("keeps memories across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-city-"));
    try {
      const first = setup([decision({ action: "speak", say: "Good morning!" }), rating(4)], ["maren"], dir);
      runToDecisionPoint(first.world, first.brain);
      await settle(first.brain);
      await first.brain.flushMemories();

      // A new world and brain, as after restarting the sim.
      const second = setup([decision({})], ["maren"], dir);
      assert.equal(second.brain.memoryOf("maren").size, 1);
      runToDecisionPoint(second.world, second.brain);
      await settle(second.brain);
      assert.match(second.records[0].user, /Good morning!/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recalls past memories into the next decision's prompt", async () => {
    const { world, brain, records } = setup([decision({ action: "speak", say: "Good morning!" })]);
    // First decision records a memory; the second should recall it.
    runToDecisionPoint(world, brain);
    await settle(brain);
    for (let i = 0; i < 24 * 60 && !brain.busy; i++) {
      world.step();
      brain.afterStep();
    }
    await settle(brain);

    assert.equal(records.length, 2, "two decision points");
    assert.ok(records[1].recalled.length > 0, "second decision recalled something");
    assert.match(records[1].user, /What you remember:/);
    assert.match(records[1].user, /Good morning!/);
  });
});
