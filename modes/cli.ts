import chalk from "chalk";
import { CliMode, type CliModeChoice } from "./constants";
import type { Session } from "./session";
import { runAgentMode } from "./agent/orchestrator";
import { runAskMode } from "./ask/orchestrator";
import { runPlanMode } from "./plan/orchestrator";
import { UserCancelledError } from "../tui/prompter";
import { RunCancelledError } from "../tui/signals";
import { reportError } from "../cli/errors";

/**
 * Run one mode and keep the menu alive afterwards: a cancelled AI run or a
 * failure is reported and the user returns to the menu. Ctrl+C / Esc at a
 * prompt (UserCancelledError) propagates so the app can say goodbye.
 */
export async function runModeSafely(session: Session, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof UserCancelledError) throw e;
    if (e instanceof RunCancelledError) {
      console.log(chalk.yellow("\nRun cancelled. Staged changes were discarded — nothing was written.\n"));
      return;
    }
    reportError(e, session.debug);
  }
}

/** CLI sub-menu: Ask / Plan / Agent / Back. Loops until Back. */
export async function runCliMode(session: Session): Promise<void> {
  while (true) {
    const mode = await session.prompter.select<CliModeChoice>({
      message: "Choose a CLI mode",
      options: [
        { value: CliMode.Ask, label: "💬 Ask", hint: "questions about this codebase (read-only)" },
        { value: CliMode.Plan, label: "✍️  Plan", hint: "step-by-step plan, then execute selected steps" },
        { value: CliMode.Agent, label: "🕵️  Agent", hint: "make changes — you approve every diff" },
        { value: CliMode.Back, label: "↩  Back" },
      ],
    });

    switch (mode) {
      case CliMode.Back:
        return;
      case CliMode.Ask:
        await runModeSafely(session, () => runAskMode(session));
        break;
      case CliMode.Plan:
        await runModeSafely(session, () => runPlanMode(session));
        break;
      case CliMode.Agent:
        await runModeSafely(session, () => runAgentMode(session));
        break;
    }
  }
}
