import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import { stepCountIs, ToolLoopAgent } from "ai";
import { AI_MAX_RETRIES } from "../../ai";
import { ToolExecutor } from "../agent/tool-executor";
import { agentConfigFrom } from "../agent/types";
import { createAgentTools } from "../agent/agent-tools";
import { generateWithProgress } from "../agent/run";
import { finishOnLastStep } from "../agent/loop-guards";
import { renderTerminalMarkdown } from "../../tui/terminal-md";
import { RunCancelledError } from "../../tui/signals";
import { createTracker, instructionsFor, type Session } from "../session";
import { describeTeamMode, getTeamContext } from "../../team/context";
import { finalizeStaged } from "../../team/finalize";
import { createWebTools } from "./web-tools";
import { generatePlan } from "./planner";
import { planToMarkdown, printPlan, selectSteps } from "./selection";
import type { Plan, PlanStep } from "./types";

export function stepPrompt(plan: Plan, step: PlanStep, index: number, total: number): string {
  const lines = [
    `Overall goal: ${plan.goal}`,
    `You are executing step ${index}/${total}: ${step.title}`,
    "",
    step.description,
  ];
  if (step.hints?.length) lines.push("", "Hints:", ...step.hints.map((h) => `- ${h}`));
  lines.push("", "Full plan for context (only do the current step):");
  for (const [i, s] of plan.steps.entries()) lines.push(`${i + 1}. ${s.title}`);
  return lines.join("\n");
}

export async function runPlanMode(session: Session, presetGoal?: string): Promise<void> {
  console.log(chalk.bold("\n✍️  Plan Mode\n"));
  const banner = describeTeamMode(await getTeamContext(session));
  if (banner) console.log(chalk.cyan(banner) + "\n");

  const goal =
    presetGoal?.trim() ||
    (
      await session.prompter.text({
        message: "What is your goal?",
        placeholder: "e.g. add input validation to the signup route",
        validate: (v) => (v.trim() ? undefined : "Please describe a goal"),
      })
    ).trim();

  const plan = await generatePlan(session, goal);
  printPlan(plan);

  const allowShell = session.config.allowShellExecution;
  const tracker = createTracker(session, "plan");
  const executor = new ToolExecutor(tracker, agentConfigFrom(session.config, { allowShellExecution: allowShell }));

  try {
    const savePlan = await session.prompter.confirm({
      message: "Save this plan as PLAN.md? (goes through the approval flow)",
      initialValue: false,
    });
    if (savePlan) {
      const md = planToMarkdown(plan);
      if (fs.existsSync(path.join(session.root, "PLAN.md"))) executor.modifyFile("PLAN.md", md);
      else executor.createFile("PLAN.md", md);
    }

    const selected = await selectSteps(plan, session.prompter);
    let proceed = false;
    if (selected.length > 0) {
      proceed = await session.prompter.confirm({
        message: `Execute ${selected.length} step${selected.length === 1 ? "" : "s"} with the agent?`,
        initialValue: true,
      });
    } else {
      console.log(chalk.dim("No steps selected."));
    }

    if (proceed) {
      const tools = {
        ...createAgentTools(executor, { allowShell }),
        ...createWebTools(tracker, session.config.firecrawlApiKey, session.config.maxToolOutputChars),
      };
      const instructions = instructionsFor(session, "plan-step", allowShell);

      for (const [i, step] of selected.entries()) {
        console.log(chalk.bold(`\n🛠️  Step ${i + 1}/${selected.length} — ${step.title}\n`));
        const agent = new ToolLoopAgent({
          model: session.model(),
          instructions,
          tools,
          stopWhen: stepCountIs(session.config.maxSteps.plan),
          prepareStep: finishOnLastStep(session.config.maxSteps.plan),
          maxOutputTokens: 4000,
          maxRetries: AI_MAX_RETRIES,
        });
        const { text } = await generateWithProgress(
          agent,
          stepPrompt(plan, step, i + 1, selected.length),
          `Step ${i + 1}/${selected.length} — working…`,
        );
        if (text.trim()) console.log(renderTerminalMarkdown(text));
      }
    }

    await finalizeStaged(session, tracker, executor, {
      task: `Plan: ${goal}`,
      summary: plan.steps.map((s, i) => `${i + 1}. ${s.title}`).join("\n"),
    });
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
