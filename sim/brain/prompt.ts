// Builds the prompt for a decision point. Every fact comes from the world, so the model never has to remember anything.
import { DECISION_ACTIONS } from "../protocol";
import type { AgentDecision } from "../protocol";
import { formatMinute, timeAtTick } from "../world/clock";
import { PERSONAS } from "../world/personas";
import type { World } from "../world/world";

export type Line = { speaker: string; line: string };

// A line someone just said to the agent, plus the lines before it in the same conversation (oldest first).
export type Heard = Line & { earlier?: Line[] };

export type Prompt = {
  system: string;
  user: string;
  // Only the facts about the moment (time, place, who's here), no memories or action menu. This is what
  // gets embedded to find relevant memories.
  situation: string;
  // Place ids the agent can pick for move_to.
  targets: string[];
  // What the agent can do right now. Speaking needs someone to hear it, and an agent that's being
  // talked to can only answer or stay quiet.
  actions: AgentDecision["action"][];
};

// `memories` are recalled observations, most relevant first. `heard` is set when the agent is replying.
export function buildPrompt(world: World, agentId: string, memories: string[] = [], heard?: Heard): Prompt {
  const agent = world.agent(agentId);
  const persona = PERSONAS[agentId];
  if (!persona) throw new Error(`No persona for "${agentId}" in sim/world/personas.ts`);

  const { day, minuteOfDay, text: time } = timeAtTick(world.tick);
  const here = world.map.location(agent.targetId);

  // Public places plus the agent's own home. Other people's homes are off the menu.
  const places = world.map.locations.filter(
    (loc) => loc.id !== here.id && (loc.kind !== "home" || loc.id === agent.spec.homeId),
  );

  const nearby = world.agents.filter((a) => a !== agent && a.x === agent.x && a.y === agent.y);
  const next = agent.nextScheduled(minuteOfDay);

  const actions = DECISION_ACTIONS.filter(
    (a) => a === "continue" || (a === "move_to" && !heard) || (a === "speak" && nearby.length > 0),
  );

  const system = [
    `You are ${agent.spec.name}, the ${persona.occupation} of LLM City, a small town.`,
    `Personality: ${persona.traits.join(", ")}.`,
    `Background: ${persona.backstory}`,
    `Your goals: ${persona.goals.join("; ")}.`,
    "",
    "You decide what to do next. Stay in character and use only the facts you are given. Do not invent people, places or events. Reply with JSON only.",
  ].join("\n");

  const situation = [
    `It is ${time} on day ${day}. You are at ${here.name}.`,
    nearby.length > 0 ? `Here with you: ${nearby.map((a) => a.spec.name).join(", ")}.` : "Nobody else is here.",
    ...(heard ? [`${heard.speaker} just said to you: "${heard.line}"`] : []),
    next
      ? `Your usual routine: at ${formatMinute(next.from)} you go to ${world.map.location(next.locationId).name}.`
      : "Your usual routine has nothing else planned for today.",
  ];

  const menu = [
    heard ? "- continue: say nothing and carry on." : "- continue: stay here and carry on with your routine.",
    ...(actions.includes("move_to")
      ? ["- move_to: walk somewhere else instead. Set target to the place id. You return to your routine when it next changes."]
      : []),
    ...(actions.includes("speak")
      ? [
          heard
            ? "- speak: reply out loud. Set say to your reply."
            : "- speak: say something out loud to the people here. Set say to what you say.",
        ]
      : []),
  ];

  const user = [
    ...(memories.length > 0 ? [`What you remember:\n${memories.map((m) => `- ${m}`).join("\n")}`, ""] : []),
    ...situation,
    "",
    ...(heard
      ? [
          ...(heard.earlier?.length
            ? [
                "Earlier in this conversation:",
                ...heard.earlier.map((l) => `- ${l.speaker === agent.spec.name ? "You" : l.speaker}: "${l.line}"`),
                "",
              ]
            : []),
          `${heard.speaker} is talking to you. Reply, or stay quiet if you have nothing to say.`,
        ]
      : [
          `Places you can go: ${places.map((p) => `${p.id} (${p.name})`).join(", ")}.`,
          "",
          "Your routine put you here, and following it is usually the right choice. Only do something else if you have a good reason.",
        ]),
    "",
    "Choose one action:",
    ...menu,
    "",
    "What do you do next?",
  ].join("\n");

  return {
    system,
    user,
    situation: situation.join(" "),
    targets: places.map((p) => p.id),
    actions,
  };
}
