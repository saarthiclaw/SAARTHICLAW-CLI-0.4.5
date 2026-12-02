import chalk from "chalk";
import { stepCountIs, ToolLoopAgent, type ToolSet } from "ai";
import { agentConfigFrom } from "./types";
import { ToolExecutor, type ApplyResult } from "./tool-executor";
import { createAgentTools } from "./agent-tools";
import { generateWithProgress } from "./run";
import { finishOnLastStep } from "./loop-guards";
import { AI_MAX_RETRIES } from "../../ai";
import { renderTerminalMarkdown } from "../../tui/terminal-md";
import { RunCancelledError } from "../../tui/signals";
import { createTracker, instructionsFor, projectRulesBlock, type Session } from "../session";
import { assertProjectOpen, describeTeamMode, getTeamContext } from "../../team/context";
import { finalizeStaged } from "../../team/finalize";
import { buildProjectBrief } from "../../context/project-context";
import { refineWithProgress, withRefinedTask } from "./refine";
import { selfCheck, fixRequest, formatProblems } from "./self-check";
import { findRelevantFiles, relevantFilesBlock } from "../../context/relevant-files";
import { projectFileSource } from "../../context/project-context";

export interface AgentRunOptions {
  allowShell: boolean;
  /** Team (Needs approval): send staged changes to the Admin without asking. */
  autoSend?: boolean;
}

export interface AgentRunOutcome {
  text: string;
  approved: boolean;
  result?: ApplyResult;
  /** Changes sent to the team Admin for approval (Needs-approval members). */
  sent?: number;
}

export async function runAgentMode(session: Session, presetTask?: string, modeOpts: { send?: boolean } = {}): Promise<void> {
  console.log(chalk.bold("\n🕵️  Agent Mode\n"));
  console.log(chalk.dim("The agent stages changes; nothing is written until you approve.\n"));

  const team = await getTeamContext(session);
  const banner = describeTeamMode(team);
  if (banner) console.log(chalk.cyan(banner) + "\n");
  assertProjectOpen(team);
  if (team.mode === "suggest_only") {
    const preset = presetTask?.trim() ?? "";
    let idea = preset;
    if (preset.length >= 10) {
      const send = await session.prompter.confirm({ message: "Your level is Suggest only, so the agent can't change code. Send this to the Admin as a suggestion?", initialValue: true });
      if (!send) return;
    } else {
      idea = (
        await session.prompter.text({
          message: "Your level is Suggest only. What would you like to suggest to the Admin?",
          placeholder: "Describe the change you'd like…",
          validate: (v) => (v.trim().length >= 10 ? undefined : "Please write at least 10 characters"),
        })
      ).trim();
    }
    await team.client!.suggest(idea.slice(0, 500));
    console.log(chalk.green("\n💡 Suggestion sent. The Admin sees it on the dashboard under Suggestions.\n"));
    return;
  }

  const task =
    presetTask?.trim() ||
    (
      await session.prompter.text({
        message: "What should the agent do?",
        placeholder: "A concrete task for this codebase…",
        validate: (v) => (v.trim() ? undefined : "Please describe a task"),
      })
    ).trim();

  let allowShell = session.config.allowShellExecution;
  if (!allowShell && !modeOpts.send) {
    allowShell = await session.prompter.confirm({
      message: "Allow shell commands in this session? (each command still needs your approval)",
      initialValue: false,
    });
  }

  await runAgentTask(session, task, { allowShell, autoSend: modeOpts.send });
}

/**
 * Run one agent task end to end: model + tools → staged changes → approval →
 * apply. On cancel or error everything staged is discarded (nothing written).
 */
export async function runAgentTask(
  session: Session,
  task: string,
  opts: AgentRunOptions,
): Promise<AgentRunOutcome> {
  // Resolve the team level before spending any AI tokens (fails fast if the dashboard is down).
  const team = await getTeamContext(session);
  assertProjectOpen(team);
  const tracker = createTracker(session, "agent");
  const executor = new ToolExecutor(
    tracker,
    agentConfigFrom(session.config, { allowShellExecution: opts.allowShell }),
  );
  const tools = createAgentTools(executor, { allowShell: opts.allowShell });

  try {
    // Internal prompt engineering: turn a short request into a precise task (never shown to the user).
    const rulesText = projectRulesBlock(session);
    const brief = buildProjectBrief(session.root, session.config.context);
    // Smart file finder (bigger projects): point the AI at the files that look related.
    const related = relevantFilesBlock(findRelevantFiles(task, projectFileSource(session.root)));
    const refined = await refineWithProgress(session.model(), task, [brief, rulesText, related].filter(Boolean).join("\n\n"));
    const agentTask = [withRefinedTask(task, refined), related].filter(Boolean).join("\n\n");

    const agent = new ToolLoopAgent({
      model: session.model(),
      instructions: instructionsFor(session, "agent", opts.allowShell),
      tools,
      stopWhen: stepCountIs(session.config.maxSteps.agent),
      prepareStep: finishOnLastStep(session.config.maxSteps.agent),
      maxOutputTokens: 4000,
      maxRetries: AI_MAX_RETRIES,
    });

    let { text } = await generateWithProgress(agent, agentTask, "Agent is thinking…");

    // Some models describe the change (or paste the code) and ask "shall I create it?" instead of
    // calling a tool. Nothing is written without approval anyway, so tell it once to go ahead.
    if (tracker.PendingMutation().length === 0 && onlyDescribedTheChange(text)) {
      console.log(chalk.dim("\nThe AI described the change instead of staging it; asking it to stage it now…"));
      const followUp = await generateWithProgress(
        agent,
        [
          { role: "user", content: agentTask },
          { role: "assistant", content: text },
          { role: "user", content: "Yes, go ahead. Stage it now with the file tools (create_file / modify_file). Do not ask again; I will review the diff before anything is written." },
        ],
        "Staging the change…",
      );
      text = followUp.text || text;
    }

    // Self-check: syntax, unclosed tags and broken links in the staged files; one round of fixes.
    text = await selfCheckAndFix(agent, executor, agentTask, text);
    if (text.trim()) console.log("\n" + renderTerminalMarkdown(text) + "\n");

    const outcome = await finalizeStaged(session, tracker, executor, { task, summary: text, autoSend: opts.autoSend });
    return { text, ...outcome };
  } catch (e) {
    const discarded = tracker.discardPending(e instanceof RunCancelledError ? "cancelled" : "aborted");
    if (discarded > 0) {
      console.log(chalk.yellow(`Discarded ${discarded} staged change${discarded === 1 ? "" : "s"} — nothing was written.`));
    }
    throw e;
  } finally {
    executor.clearStaging();
  }
}

async function selfCheckAndFix<T extends ToolSet>(agent: ToolLoopAgent<never, T>, executor: ToolExecutor, task: string, text: string): Promise<string> {
  const exists = (p: string) => executor.pathExists(p);
  const staged = executor.stagedFiles();
  if (!staged.length) return text;
  const problems = selfCheck(staged, exists);
  if (!problems.length) {
    console.log(chalk.dim("🔍 Self-check: no problems found in the staged files."));
    return text;
  }
  console.log(chalk.dim(`\n🔍 Self-check found ${problems.length} possible problem${problems.length === 1 ? "" : "s"}; asking the AI to fix ${problems.length === 1 ? "it" : "them"}…`));
  const fixed = await generateWithProgress(
    agent,
    [
      { role: "user", content: task },
      { role: "assistant", content: text || "Staged the changes." },
      { role: "user", content: fixRequest(problems) },
    ],
    "Fixing…",
  );
  const remaining = selfCheck(executor.stagedFiles(), exists);
  if (remaining.length) console.log(chalk.yellow(`⚠ Self-check: please look at these before approving:\n${formatProblems(remaining)}`));
  else console.log(chalk.green("✓ Self-check: the problems were fixed."));
  return fixed.text || text;
}

/** True when the model's reply offers or shows a change instead of staging it. */
export function onlyDescribedTheChange(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/```|^ {4}\S/m.test(t)) return true; // pasted code
  return /(would you like|shall i|should i|do you want|want me to|let me know if you('d| would)? like|can i go ahead|proceed\?)/i.test(t);
}
