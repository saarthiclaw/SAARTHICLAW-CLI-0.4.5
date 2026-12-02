import { Command, CommanderError, Option } from "commander";
import chalk from "chalk";
import { getVersion } from "./version";
import { goodbye, installSignalHandlers } from "../tui/signals";
import type { Session } from "../modes/session";

export interface GlobalOptions {
  cwd?: string;
  model?: string;
  allowShell?: boolean;
  debug?: boolean;
  banner?: boolean;
}

let warnedOnce = false;

/** Resolve workspace + config and build the session. Heavy modules load lazily. */
async function bootstrap(cmd: Command, opts: { needsTty?: string } = {}): Promise<Session> {
  const g = cmd.optsWithGlobals<GlobalOptions>();
  const [{ resolveWorkspaceRoot }, { loadConfig }, prompterMod, { createSession }] = await Promise.all([
    import("../config/workspace"),
    import("../config"),
    import("../tui/prompter"),
    import("../modes/session"),
  ]);

  if (opts.needsTty && !prompterMod.isInteractiveTerminal()) {
    throw new prompterMod.NonInteractiveError(opts.needsTty);
  }

  const root = resolveWorkspaceRoot(g.cwd);
  const config = loadConfig({ root, flags: { model: g.model, allowShell: g.allowShell } });

  if (!warnedOnce) {
    warnedOnce = true;
    process.stderr.write(chalk.dim(`📁 Workspace: ${root}\n`));
    for (const w of config.warnings) process.stderr.write(chalk.yellow(`⚠ ${w}\n`));
  }

  const prompter = prompterMod.isInteractiveTerminal()
    ? prompterMod.createClackPrompter()
    : prompterMod.createNonInteractivePrompter();
  return createSession({ config, prompter, debug: Boolean(g.debug) });
}

async function startWakeup(cmd: Command): Promise<void> {
  const session = await bootstrap(cmd, { needsTty: "`saarthiclaw wakeup`" });
  const g = cmd.optsWithGlobals<GlobalOptions>();
  const { renderBanner, runWakeup } = await import("../tui/wakeup");
  if (g.banner !== false) console.log(renderBanner(getVersion()) + "\n");
  const { hasAiAccess } = await import("../modes/session");
  if (!hasAiAccess(session)) {
    console.log(chalk.yellow("⚠ No AI key found. Run `saarthiclaw init` first, or ask your team Admin to add a Team AI key (Ask/Plan/Agent need one).\n"));
  }
  await runWakeup(session);
  goodbye();
}

function joinWords(words: string[] | string | undefined): string {
  if (!words) return "";
  return (Array.isArray(words) ? words.join(" ") : words).trim();
}

export function buildProgram(): Command {
  const program = new Command();

  program
    .name("saarthiclaw")
    .description("SaarthiClaw — an AI developer assistant for your project's terminal.\nThe AI proposes, you approve.")
    .version(getVersion(), "-v, --version", "print the version")
    .helpOption("-h, --help", "show help")
    .option("--cwd <path>", "workspace root (default: nearest folder with package.json or .git)")
    .option("--model <id>", "model id for this run (from your AI provider)")
    .option("--allow-shell", "let the agent propose shell commands this run (each still needs approval)")
    .option("--debug", "show stack traces and verbose errors")
    .addOption(new Option("--no-banner", "hide the startup banner"))
    .showHelpAfterError("(run `saarthiclaw --help` for usage)")
    .exitOverride()
    .allowExcessArguments(true)
    .action(async (_opts, cmd: Command) => {
      if (cmd.args.length > 0) {
        cmd.error(`error: unknown command '${cmd.args[0]}'`, { exitCode: 1, code: "commander.unknownCommand" });
      }
      if (process.stdin.isTTY && process.stdout.isTTY) {
        await startWakeup(cmd);
      } else {
        program.outputHelp();
        throw new CommanderError(1, "saarthiclaw.noTty", "Not a TTY: printed help instead of starting the interactive menu.");
      }
    });

  program
    .command("wakeup")
    .aliases(["wake", "start"])
    .description("open the interactive menu (CLI: Ask / Plan / Agent, or Telegram)")
    .action(async (_opts, cmd: Command) => startWakeup(cmd));

  program
    .command("init")
    .description("guided one-time setup (API key, model, safety options)")
    .action(async (_opts, cmd: Command) => {
      const session = await bootstrap(cmd, { needsTty: "`saarthiclaw init`" });
      const { runInit } = await import("./init");
      await runInit({ root: session.root, prompter: session.prompter, decorate: true });
    });

  program
    .command("doctor")
    .description("check your setup (Node, config, API key, a live test call)")
    .option("--offline", "skip the live model call")
    .action(async (opts: { offline?: boolean }, cmd: Command) => {
      const session = await bootstrap(cmd);
      const { runDoctor } = await import("./doctor");
      const code = await runDoctor(session, { live: !opts.offline });
      if (code !== 0) throw new CommanderError(code, "saarthiclaw.doctorFailed", "");
    });

  program
    .command("ask")
    .argument("[question...]", "question about the codebase (omit for the interactive prompt)")
    .option("--save <file.md>", "save the answer as Markdown (goes through the approval flow)")
    .description("ask a question about this codebase (read-only)")
    .action(async (words: string[], opts: { save?: string }, cmd: Command) => {
      const question = joinWords(words);
      const session = await bootstrap(cmd, { needsTty: question && !opts.save ? undefined : "`saarthiclaw ask` without a question or with --save" });
      const ask = await import("../modes/ask/orchestrator");
      if (question) await ask.runAskOnce(session, question, opts.save);
      else await ask.runAskMode(session);
    });

  program
    .command("plan")
    .argument("[goal...]", "what you want to achieve")
    .description("generate a step-by-step plan, pick steps, execute them with approval")
    .action(async (words: string[], _opts, cmd: Command) => {
      const session = await bootstrap(cmd, { needsTty: "`saarthiclaw plan`" });
      const { runPlanMode } = await import("../modes/plan/orchestrator");
      await runPlanMode(session, joinWords(words));
    });

  program
    .command("agent")
    .argument("[task...]", "task for the agent")
    .description("let the agent stage changes; you review and approve every diff")
    .option("--send", "team (Needs approval): send the changes to the Admin without asking; no shell commands")
    .action(async (words: string[], opts: { send?: boolean }, cmd: Command) => {
      const task = joinWords(words);
      const session = await bootstrap(cmd, { needsTty: opts.send && task ? undefined : "`saarthiclaw agent`" });
      const { runAgentMode } = await import("../modes/agent/orchestrator");
      await runAgentMode(session, task, { send: opts.send });
    });

  program
    .command("telegram")
    .description("run the Telegram remote-control bot (owner only) until Ctrl+C")
    .action(async (_opts, cmd: Command) => {
      const session = await bootstrap(cmd);
      const { runTelegramMode } = await import("../modes/telegram/index");
      await runTelegramMode(session);
    });

  program
    .command("history")
    .description("show the audit trail of staged / approved / applied actions")
    .option("--last <n>", "number of events to show", "20")
    .action(async (opts: { last: string }, cmd: Command) => {
      const g = cmd.optsWithGlobals<GlobalOptions>();
      const { resolveWorkspaceRoot } = await import("../config/workspace");
      const { runHistory } = await import("./history");
      const n = Number.parseInt(opts.last, 10);
      runHistory(resolveWorkspaceRoot(g.cwd), Number.isFinite(n) && n > 0 ? n : 20);
    });

  const team = program
    .command("team")
    .description("work with a team dashboard: connect, sync approved changes, suggest, invite")
    .action(async (_opts, cmd: Command) => {
      const session = await bootstrap(cmd);
      const { teamStatus } = await import("./team");
      await teamStatus(session);
    });

  team
    .command("connect")
    .alias("join")
    .argument("[url]", "dashboard address, e.g. http://127.0.0.1:3000")
    .description("link this project to a dashboard with your access key (Admin or member)")
    .action(async (url: string | undefined, _opts, cmd: Command) => {
      const session = await bootstrap(cmd, { needsTty: process.env.SAARTHICLAW_TEAM_KEY ? undefined : "`saarthiclaw team connect` (or set SAARTHICLAW_TEAM_KEY)" });
      const { teamConnect } = await import("./team");
      await teamConnect(session, url);
    });

  team
    .command("status")
    .description("who you are, your level, and what is waiting")
    .action(async (_opts, cmd: Command) => {
      const session = await bootstrap(cmd);
      const { teamStatus } = await import("./team");
      await teamStatus(session);
    });

  team
    .command("sync")
    .description("apply your changes the Admin approved; show rejections")
    .option("-y, --yes", "apply approved changes without asking")
    .option("-w, --wait", "keep waiting until the Admin has decided on everything")
    .action(async (opts: { yes?: boolean; wait?: boolean }, cmd: Command) => {
      const session = await bootstrap(cmd);
      const g = cmd.optsWithGlobals<GlobalOptions>();
      const { teamSync } = await import("./team");
      await teamSync(session, { yes: opts.yes, wait: opts.wait, allowShell: g.allowShell });
    });

  team
    .command("watch")
    .description("keep this folder and the team website in step (approved website changes come down here; Admin/Trusted edits go up)")
    .option("--once", "sync one time and exit")
    .option("--prefer <side>", "when both sides changed a file: website | laptop")
    .option("--interval <seconds>", "how often to check (default 2)")
    .action(async (opts: { once?: boolean; prefer?: string; interval?: string }, cmd: Command) => {
      const session = await bootstrap(cmd);
      const { teamWatch } = await import("./team");
      await teamWatch(session, opts);
    });

  team
    .command("suggest")
    .argument("[idea...]", "your idea for the Admin")
    .description("send an idea to the Admin (any level, including Suggest only)")
    .action(async (words: string[], _opts, cmd: Command) => {
      const idea = joinWords(words);
      const session = await bootstrap(cmd, { needsTty: idea ? undefined : "`saarthiclaw team suggest` without text" });
      const { teamSuggest } = await import("./team");
      await teamSuggest(session, idea);
    });

  team
    .command("invite")
    .argument("[name]", "developer's name")
    .option("--level <level>", "trusted | needs-approval | suggest-only")
    .description("(Admin) add a developer and print their one-time access key")
    .action(async (name: string | undefined, opts: { level?: string }, cmd: Command) => {
      const session = await bootstrap(cmd, { needsTty: name ? undefined : "`saarthiclaw team invite` without a name" });
      const { teamInvite } = await import("./team");
      await teamInvite(session, name ?? "", opts.level);
    });

  team
    .command("inbox")
    .description("(Admin) suggestions you forwarded to the agent; run the agent on one")
    .action(async (_opts, cmd: Command) => {
      const session = await bootstrap(cmd);
      const { teamInbox } = await import("./team");
      await teamInbox(session);
    });

  team
    .command("disconnect")
    .alias("leave")
    .description("unlink this project from the dashboard (back to solo mode)")
    .action(async (_opts, cmd: Command) => {
      const session = await bootstrap(cmd, { needsTty: "`saarthiclaw team disconnect`" });
      const { teamDisconnect } = await import("./team");
      await teamDisconnect(session);
    });

  program.addHelpText(
    "after",
    `
Examples:
  $ npx saarthiclaw init                 one-time setup
  $ npx saarthiclaw team watch           keep this folder in step with the team website
  $ npx saarthiclaw                      open the menu (same as wakeup)
  $ npx saarthiclaw ask "where is auth handled?"
  $ npx saarthiclaw agent "add a /health route" --allow-shell
  $ npx saarthiclaw doctor

Team (optional — working alone needs none of this):
  $ npx saarthiclaw team connect http://127.0.0.1:3000   link this project with your key
  $ npx saarthiclaw team sync --wait                     apply changes once the Admin approves
  $ npx saarthiclaw team suggest "add dark mode"
  $ npx saarthiclaw team invite Riya --level needs-approval   (Admin)`,
  );

  return program;
}

/** Entry point. Returns the process exit code (0 success/cancel, 1 error). */
export async function main(argv: string[] = process.argv): Promise<number> {
  installSignalHandlers();
  const debug = argv.includes("--debug");

  // `saarthiclaw --help | head` closes the pipe early: exit quietly instead of crashing.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE") process.exit(0);
      throw err;
    });
  }

  process.on("unhandledRejection", async (reason) => {
    const { reportError } = await import("./errors");
    reportError(reason, debug);
    process.exit(1);
  });

  const program = buildProgram();
  try {
    await program.parseAsync(argv);
    return 0;
  } catch (e) {
    if (e instanceof CommanderError) {
      return e.exitCode;
    }
    const { UserCancelledError } = await import("../tui/prompter");
    if (e instanceof UserCancelledError) {
      goodbye();
      return 0;
    }
    const { RunCancelledError } = await import("../tui/signals");
    if (e instanceof RunCancelledError) {
      console.log(chalk.yellow("\nRun cancelled. Staged changes were discarded — nothing was written."));
      return 0;
    }
    const { reportError } = await import("./errors");
    reportError(e, debug);
    return 1;
  }
}
