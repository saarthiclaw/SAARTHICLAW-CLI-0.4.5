import chalk from "chalk";
import figlet from "figlet";
import { MainMenu, type MainMenuChoice } from "../modes/constants";
import { runCliMode, runModeSafely } from "../modes/cli";
import type { Session } from "../modes/session";

export function renderBanner(version: string): string {
  let art: string;
  try {
    art = figlet.textSync("SaarthiClaw");
  } catch {
    art = "SaarthiClaw";
  }
  return [
    chalk.bold.cyan(art),
    `${chalk.bold("Your AI dev intern that always asks the senior first.")}  ${chalk.dim(`v${version}`)}`,
  ].join("\n");
}

/** Main menu loop: CLI / Telegram / Exit. */
export async function runWakeup(session: Session): Promise<void> {
  while (true) {
    const choice = await session.prompter.select<MainMenuChoice>({
      message: "Which mode do you want?",
      options: [
        { value: MainMenu.Cli, label: "🖥  CLI", hint: "Ask · Plan · Agent" },
        { value: MainMenu.Team, label: "👥 Team", hint: "dashboard: status · sync · suggest" },
        { value: MainMenu.Telegram, label: "📱 Telegram", hint: "control SaarthiClaw from your phone" },
        { value: MainMenu.Exit, label: "🚪 Exit" },
      ],
    });

    if (choice === MainMenu.Exit) return;

    if (choice === MainMenu.Cli) {
      await runCliMode(session);
      continue;
    }

    if (choice === MainMenu.Team) {
      await runTeamMenu(session);
      continue;
    }

    if (choice === MainMenu.Telegram) {
      await runModeSafely(session, async () => {
        const { runTelegramMode } = await import("../modes/telegram/index");
        await runTelegramMode(session);
      });
    }
  }
}

/** Team sub-menu. Solo projects are offered to connect; nothing here is required to work alone. */
async function runTeamMenu(session: Session): Promise<void> {
  const team = await import("../cli/team");
  const { readTeamLink } = await import("../team/store");
  while (true) {
    const link = readTeamLink(session.root, session.env ?? process.env);
    type Choice = "status" | "sync" | "suggest" | "inbox" | "connect" | "disconnect" | "back";
    const options: Array<{ value: Choice; label: string; hint?: string }> = link
      ? [
          { value: "status", label: "📊 Status", hint: "your level and what is waiting" },
          ...(link.role === "admin"
            ? [{ value: "inbox" as Choice, label: "📥 Agent inbox", hint: "suggestions you forwarded" }]
            : [
                { value: "sync" as Choice, label: "🔄 Sync", hint: "apply changes the Admin approved" },
                { value: "suggest" as Choice, label: "💡 Suggest", hint: "send an idea to the Admin" },
              ]),
          { value: "connect", label: "🔑 Reconnect", hint: "new key or address" },
          { value: "disconnect", label: "⛔ Disconnect", hint: "back to solo mode" },
          { value: "back", label: "↩  Back" },
        ]
      : [
          { value: "connect", label: "🔗 Connect to a dashboard", hint: "needs the address and your key" },
          { value: "status", label: "ℹ  What is team mode?" },
          { value: "back", label: "↩  Back" },
        ];
    const choice = await session.prompter.select<Choice>({ message: link ? `Team · ${link.server}` : "Team (this project works solo)", options });
    if (choice === "back") return;
    await runModeSafely(session, async () => {
      if (choice === "status") await team.teamStatus(session);
      if (choice === "sync") await team.teamSync(session, {});
      if (choice === "suggest") await team.teamSuggest(session, "");
      if (choice === "inbox") await team.teamInbox(session);
      if (choice === "connect") await team.teamConnect(session);
      if (choice === "disconnect") await team.teamDisconnect(session);
    });
  }
}
