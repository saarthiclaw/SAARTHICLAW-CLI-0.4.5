/** Top-level menu choices shown by `saarthiclaw wakeup`. */
export const MainMenu = {
  Cli: "cli",
  Telegram: "telegram",
  Team: "team",
  Exit: "exit",
} as const;
export type MainMenuChoice = (typeof MainMenu)[keyof typeof MainMenu];

/** CLI sub-modes. */
export const CliMode = {
  Ask: "ask",
  Plan: "plan",
  Agent: "agent",
  Back: "back",
} as const;
export type CliModeChoice = (typeof CliMode)[keyof typeof CliMode];
