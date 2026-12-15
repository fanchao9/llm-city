// Central settings for the simulation process. Override with environment variables.
export const config = {
  ollamaUrl: process.env.OLLAMA_URL ?? "http://localhost:11434",
  chatModel: process.env.CHAT_MODEL ?? "llama3.1:8b",
  embedModel: process.env.EMBED_MODEL ?? "nomic-embed-text",
  llmTimeoutMs: Number(process.env.LLM_TIMEOUT_MS ?? 60_000),
  keepAlive: process.env.LLM_KEEP_ALIVE ?? "30m",
  thinkingAgents: (process.env.THINKING_AGENTS ?? "maren")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean),
  conversationLines: Number(process.env.CONVERSATION_LINES ?? 4),
  dataDir: process.env.DATA_DIR ?? "data",
  simPort: Number(process.env.SIM_PORT ?? 4000),
  uiOrigins: (process.env.UI_ORIGINS ?? "http://localhost:3000,http://127.0.0.1:3000").split(","),
};
