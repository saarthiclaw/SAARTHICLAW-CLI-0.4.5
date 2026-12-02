import chalk from "chalk";
import { WELCOME, BOT_COMMANDS } from "./constant";
import { registerHandlers } from "./handler";
import { MissingApiKeyError } from "../../ai";
import { UserFacingError } from "../../cli/errors";
import { waitForInterrupt } from "../../tui/signals";
import type { Session } from "../session";

/**
 * Remote mode: control the same engine from Telegram (owner only).
 * Runs until Ctrl+C, then stops the bot cleanly and returns.
 */
export async function runTelegramMode(session: Session): Promise<void> {
  const { getTeamContext } = await import("../../team/context");
  const team = await getTeamContext(session);
  if (team.mode === "needs_approval" || team.mode === "suggest_only") {
    throw new UserFacingError(
      "Telegram remote control is for the Admin and Trusted members.",
      "Your changes go through the dashboard instead: use `saarthiclaw agent`, then `saarthiclaw team sync`.",
    );
  }
  const token = session.config.telegramBotToken;
  const ownerId = session.config.telegramOwnerId;

  if (!token || !ownerId) {
    throw new UserFacingError(
      "Telegram is not configured.",
      "Run `saarthiclaw init` and add TELEGRAM_BOT_TOKEN (from @BotFather) and TELEGRAM_OWNER_ID\n" +
        "(your numeric Telegram user id, e.g. from @userinfobot).",
    );
  }
  if (!/^\d+$/.test(ownerId)) {
    throw new UserFacingError(
      `TELEGRAM_OWNER_ID must be your numeric Telegram user id (got "${ownerId}").`,
      "Message @userinfobot on Telegram to find it.",
    );
  }
  const { hasAiAccess } = await import("../session");
  if (!hasAiAccess(session)) throw new MissingApiKeyError();

  console.log(chalk.bold("\n📱 Telegram Mode\n"));

  const { Telegraf } = await import("telegraf");
  const bot = new Telegraf(token);
  registerHandlers(bot, session);

  let username: string;
  try {
    username = (await bot.telegram.getMe()).username;
  } catch (e) {
    const code = (e as { code?: number }).code;
    throw new UserFacingError(
      code === 401 || code === 404
        ? "Telegram rejected the bot token."
        : `Could not connect to Telegram: ${(e as Error).message}`,
      code === 401 || code === 404
        ? "Check TELEGRAM_BOT_TOKEN (from @BotFather) or re-run `saarthiclaw init`."
        : "Check your internet connection and try again.",
    );
  }

  await bot.telegram.setMyCommands(BOT_COMMANDS).catch(() => undefined);
  try {
    await bot.telegram.sendMessage(ownerId, WELCOME, { parse_mode: "Markdown" });
    console.log(chalk.green(`Sent a welcome message to the owner (${ownerId}).`));
  } catch {
    console.log(
      chalk.yellow(`Could not message the owner yet — open https://t.me/${username} in Telegram and press Start.`),
    );
  }

  const interrupt = waitForInterrupt();
  let launchError: unknown;
  const launched = bot
    .launch({ dropPendingUpdates: true })
    .catch((e: unknown) => {
      launchError = e;
    });

  console.log(chalk.green(`🤖 @${username} is listening. Only user ${ownerId} can use it.`));
  console.log(chalk.dim("Shell commands are " + (session.config.allowShellExecution ? "ENABLED (each needs approval)" : "disabled") + ". Press Ctrl+C to stop.\n"));

  await Promise.race([interrupt.promise, launched]);
  interrupt.dispose();
  try {
    bot.stop("SIGINT");
  } catch {
    // already stopped
  }
  if (launchError) {
    throw new UserFacingError(`The Telegram bot stopped unexpectedly: ${(launchError as Error).message}`);
  }
  console.log(chalk.dim("\nTelegram bot stopped.\n"));
}
