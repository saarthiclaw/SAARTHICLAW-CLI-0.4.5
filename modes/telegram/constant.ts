export const WELCOME = [
  "👋 Hi! I am *SaarthiClaw*. Here is what I can do:\n",
  "/ask <question> – Ask a question about the codebase",
  "/agent <task> – Let the agent stage changes (you approve them here)",
  "/plan <goal> – Generate a step-by-step plan, pick steps, execute",
  "/help – Show this message",
].join("\n");

export const BOT_COMMANDS = [
  { command: "ask", description: "Ask a question about the codebase" },
  { command: "agent", description: "Run the agent on a task" },
  { command: "plan", description: "Generate a step-by-step plan" },
  { command: "help", description: "Show help" },
];
