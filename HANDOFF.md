# LLM City: handoff notes

Written 2026-12-15 so work can continue on another machine or with another agent. Last commit when this was
written: `a13125c Update UI after every turn`. Everything was committed and pushed. 95 tests pass, `tsc` is clean.

`PLAN.md` is the original plan and has not been updated with progress. This file is the current status.

## What this project is

A town simulation. Five NPCs (Maren, Dorrik, Ilsa, Tobias, Edda) walk around a 2D grid. A browser canvas shows it
live. By default only Maren is driven by a local LLM. The rest follow fixed daily schedules. The LLM-driven agents
have memories, can talk to each other, and decide what to do at certain moments. It is also a learning project for
how LLM apps work, so keep explanations plain.

Stack: TypeScript only. Local Ollama (`llama3.1:8b` for chat, `nomic-embed-text` for embeddings). Node v24.
The simulation (`sim/`) is its own Node process run with `tsx`. The Next.js app (`app/`) is only the canvas UI.
Hardware is an RTX 3070 with 8 GB VRAM, so the model handles roughly one request at a time.

## How to work with the user (read this first)

- **Never commit, stage, stash, amend or push.** The user makes every commit themselves. This was said firmly,
  more than once. Do not create commits anywhere (not even in a scratch clone).
- **Work in small steps.** After each step, say which files changed and give a short commit message so the user can
  commit before you continue. Then wait or propose the next step. Do not bundle several steps.
- **Verify every step** with `npx tsc --noEmit -p .` and `npm run test:sim` before handing it over.
- **Be quick and plain.** Short answers, no filler. The user has said "hurry up" when replies got long.
- **Comments:** short, human, and explain the why. No stiff or repetitive "AI documentation" style. The user has
  asked for this cleanup twice. Don't restate what the code obviously does.
- **Only touch what was asked.** Leave the user's own edits alone (they trim comments and tweak files by hand).
  Always re-read a file before editing it, since the user may have changed it.
- **Next.js here is not the one you know.** `AGENTS.md` says to read `node_modules/next/dist/docs/` before writing
  Next-specific code. So far the UI only uses plain React in client components.

### Windows and PowerShell gotchas

- Shell is PowerShell. `$env:X=""` **deletes** the variable instead of setting it empty. To run with no thinking
  agents use `$env:THINKING_AGENTS=","`.
- The command tool sometimes returns empty or dropped output. If that happens, rerun with the output redirected to a
  file (`cmd /c "npm run test:sim > t.log 2>&1"`), read it, then delete it. Run `tsc` and the tests as separate calls.
- Source files have mixed line endings (some LF, some CRLF, because of git autocrlf). The edit tool keeps each
  file's own endings. Don't rewrite whole files with PowerShell `Set-Content`, which can change endings or add a BOM.
- npm prints an "update available" notice. Ignore it.
- Source files compile as CommonJS under tsx, so top-level `await` doesn't work in scripts. Wrap in `async function main()`.

## Running it

```powershell
ollama list              # should show llama3.1:8b and nomic-embed-text
npm run sim              # terminal 1: simulation on http://127.0.0.1:4000
npm run dev              # terminal 2: UI on http://localhost:3000
```

Press Play, set speed to 5x. Other commands:

```powershell
npm run test:sim         # 95 tests, no Ollama needed (uses a fake LLM)
npx tsc --noEmit -p .
npm run lint             # a few old warnings about unused vars, not errors
```

Run without the LLM (Phase 2 mode): `$env:THINKING_AGENTS=","; npm run sim`.
Let two agents talk: `$env:THINKING_AGENTS="maren,dorrik"; npm run sim`. They share the tavern around 12:43.

### Environment variables (`sim/config.ts`)

| Variable | Default | Meaning |
|---|---|---|
| `THINKING_AGENTS` | `maren` | Comma-separated ids driven by the LLM |
| `CONVERSATION_LINES` | `4` | Max lines in one conversation, counting the first. 1 means nobody replies |
| `DATA_DIR` | `data` | Where memories are saved (`data/memories/<agent>.jsonl`, gitignored) |
| `CHAT_MODEL` / `EMBED_MODEL` | `llama3.1:8b` / `nomic-embed-text` | Ollama models |
| `OLLAMA_URL` | `http://localhost:11434` | |
| `LLM_TIMEOUT_MS` / `LLM_KEEP_ALIVE` | `60000` / `30m` | Per-request timeout, model keep-alive |
| `SIM_PORT` / `UI_ORIGINS` | `4000` / localhost:3000 | Server port and allowed browser origins |

## Where things stand

| Phase | What | Status |
|---|---|---|
| 0, 1 | Ollama setup, lab scripts in `sim/lab/` (prompts, JSON output, embeddings, grounding) | Done |
| 2 | World with no LLM: ASCII map, A* pathfinding, game clock, schedules, SSE server, canvas UI | Done |
| 3 | One thinking agent: personas, LLM decisions, prompt inspector, speech bubbles | Done |
| 4 | Memory: rated, embedded, saved to disk, retrieved by recency + importance + relevance | Done |
| 5 | Multiple agents, conversation, gossip | Conversation done, gossip not started |
| 6 | Trade (inventories, prices, needs) | Not started |
| 7 | User-typed events, daily planning, reflection | Not started |
| 8 | Polish: memory browser, call budget, save/load, extras | Not started |

## How it works

**Tick loop** (`sim/server.ts`). 1 tick = 1 game minute. The server steps the world at the chosen speed (1x, 5x,
20x, 60x ticks per second). Each tick every agent walks one tile along its A* path toward the place its schedule
names. The world starts at 05:00 on day 1.

**Decision points.** When a thinking agent arrives at the place its *schedule* sent it, the world flags it
(`Agent.update` returns true, `World.takeDecisionPoints()`). Arriving somewhere the LLM chose does not count, so
the LLM can't chain moves forever. The server calls `brain.afterStep()` after every step.

**The clock waits.** While `brain.busy` is true the server does not advance time. So the world always waits for the
LLM. This keeps answers fresh but means every model call pauses the sim.

**One turn** (`Brain.takeTurn` in `sim/brain/brain.ts`):
1. Wait for the agent's last background memory write, so it can be recalled.
2. Embed the situation text and pick the top 5 memories (`sim/world/retrieval.ts`).
3. Build the prompt (`sim/brain/prompt.ts`) from world facts, recalled memories, and, when replying, the line just
   heard plus earlier lines of the conversation.
4. Ask the model with a JSON schema (`sim/llm/client.ts`, `chatJson`). Zod validates the answer, one retry,
   then a fallback of "continue".
5. Apply the decision to the agent, send a call record to the UI, send a state update.
6. Remember it in the background (rate importance, embed, save). Routine "continue" gets a fixed importance and
   skips the rating call. Fallbacks and staying quiet in a conversation are not remembered.

**Actions.** `continue` (stay, follow routine), `move_to` (go elsewhere until the schedule next changes), `speak`
(say a line). `speak` only appears when someone is on the same tile. Replying only offers `speak` or `continue`.

**Conversations** (`Brain.converse`). After a `speak`, thinking agents on the same tile answer in turn. Whoever has
gone longest without speaking goes next, so three people rotate. It stops when someone stays quiet, a call fails,
or `CONVERSATION_LINES` lines have been spoken. The clock is held for the whole exchange. Everyone who speaks or
hears a line remembers it ("X said to you: ..."). The UI gets a state update after every turn.

**Memory** (`sim/world/memory.ts`). Append-only list per agent, saved as JSONL. The world clock restarts at tick 0
on every run, so the store keeps an offset that shifts new memories after saved ones; recency uses
`store.timelineTick(worldTick)`. `close()` stops writing (used on reset so late writes from the old run are
dropped). Reset keeps saved memories. To wipe them, delete `data/memories/`.

**Server/UI protocol** (`sim/protocol.ts`). SSE at `GET /events` sends `init` (map), `calls` (history), `state`
(every change) and `call` (each new decision). `POST /control` takes play, pause, step, reset, speed. The UI
(`app/town-view.tsx`, `app/call-inspector.tsx`) draws the canvas, speech bubbles, a "thinking" status, and an
inspector that shows each call's prompts, raw answers, recalled memories and timing.

### File map

```
sim/server.ts            tick loop, HTTP, SSE
sim/config.ts            env settings
sim/protocol.ts          types shared with the UI
sim/world/               map, clock, pathfinding, agents, world, personas, memory, retrieval (+ tests)
sim/brain/brain.ts       Brain: turns, conversations, background memory
sim/brain/prompt.ts      builds prompts from world facts
sim/brain/remember.ts    rate + embed + store a memory
sim/llm/client.ts        Ollama client, queue, chatJson (schema + validate + retry)
app/                     Next.js UI (canvas, inspector)
sim/lab/                 learning scripts (lab:00 ... lab:08), not used by the sim
```

Tests: `world.test.ts`, `brain.test.ts` (fake LLM, scripted replies), `memory.test.ts`, `remember.test.ts`,
`retrieval.test.ts`. All listed in the `test:sim` script. Add new test files there.

## Known limits and things to watch

- **Never run against real Ollama in a conversation yet.** Everything about conversations is tested only with a fake
  model. A real run is the next thing to try, and may need prompt tuning.
- **The 8B model is unreliable.** It sometimes picks an action that contradicts its own "thought". Earlier it said
  something to an empty room and rated that memory 8/10, which is why `speak` is hidden when alone.
- **"Nearby" means the exact same tile.** Agents all walk to a location's door tile, so this works for now.
- **Replies are one model call each, with the clock held.** A 4-line conversation pauses time for roughly 4 to 6
  seconds. More thinking agents will make this worse.
- **Speech bubbles overlap.** Two agents talking stand on the same tile, so their bubbles draw on top of each other.
  Not fixed yet (next step).
- **A line stays visible for 60 game minutes**, which is about one second at 60x.
- **Not checked in a browser:** the "N recalled" badge and recalled-memories list in the inspector, and the
  speech bubbles during a conversation. They compile and the data is sent, but nobody has looked at them.
- **Memory data is local.** `data/` is gitignored, so memories do not move between machines.
- The first Ollama calls after idle are slow (model load): 10 to 70 seconds was seen. After that a decision is
  about 1 second, rating about 0.15 s, an embed about 15 ms.

## Next steps, in order

1. **Stack the speech bubbles** (UI only, `app/town-view.tsx`, `drawBubble` and the `bubbles` list in the render
   loop). When two agents on the same tile speak, lay the bubbles out one above the other and show the speaker's
   name. Keep the tail on the lowest bubble only.
2. **Run a real conversation** with Ollama up (`THINKING_AGENTS=maren,dorrik`, watch the tavern around 12:43 at 5x).
   Look at the inspector, decide what is off, and tune `prompt.ts`. Maybe lines get repetitive, maybe replies ignore
   the thread.
3. **Gossip** (rest of Phase 5). Tag a memory with who it came from, let an agent pass heard news to someone else,
   and let it get distorted. Needs a way for a memory to carry its source.
4. **Wider perception.** "Nearby" could be a radius instead of the same tile.
5. **Scaling.** Going past 2 or 3 thinking agents will stall the sim because calls are serial and the clock waits.
   Likely needs a call budget, a cooldown between conversations, or a clock that doesn't wait for everything.
6. **Phase 6 to 8** from `PLAN.md`: trade (inventories, the model proposes and code validates), user-typed events,
   daily planning and reflection, then polish (memory browser, save/load, call budget). Update `PLAN.md` as phases
   finish.

## Recent commit history (newest first)

```
a13125c Update UI after every turn
ac2db2c Show earlier lines of conversation in reply prompts
88d4bba Let thinking agents converse up to a line limit
22b4caa Let first thinking listener reply to spoken dialogue
7349a8d Split think() into a wrapper and takeTurn()
169fd1a Let prompt include line someone else just said, for replies
```

Before these: comment cleanups, speak-only-when-heard, listeners remember, persistence to JSONL, background memory
writes, retrieval scoring, the memory store, then Phase 3 (brain, prompt, client, personas) and Phase 2 (world).
