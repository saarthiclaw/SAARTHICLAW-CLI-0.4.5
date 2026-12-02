import { stepCountIs, ToolLoopAgent } from "ai";
import { AI_MAX_RETRIES } from "../../ai";
import { ToolExecutor } from "../agent/tool-executor";
import { createAgentTools, createReadOnlyTools } from "../agent/agent-tools";
import { agentConfigFrom, readOnlyAgentConfig } from "../agent/types";
import { createWebTools } from "../plan/web-tools";
import { dedupeReadOnlyTools, finishOnLastStep } from "../agent/loop-guards";
import type { Plan, PlanStep } from "../plan/types";
import { stepPrompt } from "../plan/orchestrator";
import { createTracker, instructionsFor, type Session } from "../session";
import { finishOrApprove } from "./approval-session";
import { replyMd, type Replier } from "./text";

export async function runAsk(session: Session, ctx: Replier, question: string): Promise<void> {
  const tracker = createTracker(session, "telegram");
  const executor = new ToolExecutor(tracker, readOnlyAgentConfig(session.config));
  const agent = new ToolLoopAgent({
    model: session.model(),
    instructions: instructionsFor(session, "telegram-ask", false),
    tools: dedupeReadOnlyTools({
      ...createReadOnlyTools(executor),
      ...createWebTools(tracker, session.config.firecrawlApiKey, session.config.maxToolOutputChars),
    }),
    stopWhen: stepCountIs(session.config.maxSteps.ask),
    prepareStep: finishOnLastStep(session.config.maxSteps.ask),
    maxOutputTokens: 4000,
    maxRetries: AI_MAX_RETRIES,
  });
  const { text } = await agent.generate({ prompt: question });
  await replyMd(ctx, text?.trim() || "(no answer)");
}

export async function runAgent(session: Session, ctx: Replier, chatId: number, goal: string): Promise<void> {
  const allowShell = session.config.allowShellExecution;
  const tracker = createTracker(session, "telegram");
  const executor = new ToolExecutor(tracker, agentConfigFrom(session.config));
  try {
    const agent = new ToolLoopAgent({
      model: session.model(),
      instructions: instructionsFor(session, "telegram-agent", allowShell),
      tools: createAgentTools(executor, { allowShell }),
      stopWhen: stepCountIs(session.config.maxSteps.agent),
    prepareStep: finishOnLastStep(session.config.maxSteps.agent),
      maxOutputTokens: 4000,
      maxRetries: AI_MAX_RETRIES,
    });
    const { text } = await agent.generate({ prompt: goal });
    if (text?.trim()) await replyMd(ctx, text.trim());
    await finishOrApprove(ctx, chatId, tracker, executor, session.root, "✅ Done. No file changes were needed.");
  } catch (e) {
    tracker.discardPending("aborted");
    executor.clearStaging();
    throw e;
  }
}

export async function runPlanSteps(
  session: Session,
  ctx: Replier,
  chatId: number,
  plan: Plan,
  steps: PlanStep[],
): Promise<void> {
  const allowShell = session.config.allowShellExecution;
  const tracker = createTracker(session, "telegram");
  const executor = new ToolExecutor(tracker, agentConfigFrom(session.config));
  const tools = {
    ...createAgentTools(executor, { allowShell }),
    ...createWebTools(tracker, session.config.firecrawlApiKey, session.config.maxToolOutputChars),
  };
  try {
    for (const [i, step] of steps.entries()) {
      await ctx.reply(`🔨 Step ${i + 1}/${steps.length} — ${step.title}`);
      const agent = new ToolLoopAgent({
        model: session.model(),
        instructions: instructionsFor(session, "plan-step", allowShell),
        tools,
        stopWhen: stepCountIs(session.config.maxSteps.plan),
    prepareStep: finishOnLastStep(session.config.maxSteps.plan),
        maxOutputTokens: 4000,
        maxRetries: AI_MAX_RETRIES,
      });
      const { text } = await agent.generate({ prompt: stepPrompt(plan, step, i + 1, steps.length) });
      if (text?.trim()) await replyMd(ctx, text.trim());
    }
    await finishOrApprove(ctx, chatId, tracker, executor, session.root, "✅ Done. No file changes were needed.");
  } catch (e) {
    tracker.discardPending("aborted");
    executor.clearStaging();
    throw e;
  }
}
