import { Output, extractJsonMiddleware, generateText, stepCountIs, wrapLanguageModel } from "ai";
import { z } from "zod";
import chalk from "chalk";

import { AI_MAX_RETRIES } from "../../ai";
import { ToolExecutor, clipOutput } from "../agent/tool-executor";
import { readOnlyAgentConfig } from "../agent/types";
import { createReadOnlyTools } from "../agent/agent-tools";
import { dedupeReadOnlyTools, finishOnLastStep, REPEAT_NOTE } from "../agent/loop-guards";
import { createWebTools } from "./web-tools";
import type { Plan, PlanStep } from "./types";
import { createTracker, instructionsFor, type Session } from "../session";
import { Activity } from "../../tui/ui";
import { runCancellable, RunCancelledError } from "../../tui/signals";

export const planSchema = z.object({
  researchSummary: z.string().nullable(),
  steps: z
    .array(
      z.object({
        title: z.string(),
        description: z.string(),
        hints: z.array(z.string()).nullable(),
        complexity: z.enum(["low", "medium", "high"]).nullable(),
      }),
    )
    .min(1)
    .max(15),
});

export type RawPlan = z.infer<typeof planSchema>;

/** Normalise the model's structured output into a Plan. */
export function toPlan(goal: string, raw: RawPlan): Plan {
  const steps: PlanStep[] = raw.steps.map((s, i) => ({
    id: `step-${i + 1}`,
    title: s.title.trim(),
    description: s.description.trim(),
    hints: s.hints ?? undefined,
    complexity: s.complexity ?? undefined,
  }));
  return { goal, researchSummary: raw.researchSummary ?? undefined, steps };
}

export interface GeneratePlanOptions {
  /** Show a spinner on the terminal (CLI). Telegram passes false. */
  showProgress?: boolean;
}

interface ToolResultLike {
  toolName?: string;
  input?: unknown;
  output?: unknown;
}

const MAX_FINDINGS_CHARS = 40_000;
const MAX_PER_RESULT_CHARS = 6_000;

/** Turn the research phase's tool results into a compact, de-duplicated text digest. */
export function digestFindings(results: ToolResultLike[], notes: string): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const r of results) {
    const output = typeof r.output === "string" ? r.output : JSON.stringify(r.output ?? "");
    if (!output || output === REPEAT_NOTE) continue;
    const key = `${r.toolName}:${JSON.stringify(r.input)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const block = `### ${r.toolName} ${JSON.stringify(r.input)}\n${clipOutput(output, MAX_PER_RESULT_CHARS)}`;
    if (total + block.length > MAX_FINDINGS_CHARS) {
      parts.push("…(more findings omitted)");
      break;
    }
    parts.push(block);
    total += block.length;
  }
  if (notes.trim()) parts.unshift(`## Research notes\n${notes.trim()}`);
  return parts.join("\n\n") || "(no findings)";
}

const WRITE_PLAN_PROMPT = (goal: string, findings: string) =>
  [
    `User goal:\n${goal}`,
    "",
    "Below is everything learned while researching the codebase. Using ONLY this, write the implementation plan now.",
    "Respond with JSON matching the schema: researchSummary (2-4 sentences about what exists today) and 1-15 concrete, ordered steps.",
    "Each step must name the files to create or change and what to do. Do not ask questions and do not call tools.",
    "",
    "# Findings",
    findings,
  ].join("\n");

/**
 * Two phases so a plan is always produced:
 * 1. Research with read-only tools (repeat calls short-circuited; tools are
 *    switched off on the last step so the model must write notes).
 * 2. A separate, tool-free call that turns the findings into the JSON plan.
 */
export async function generatePlan(
  session: Session,
  goal: string,
  options: GeneratePlanOptions = {},
): Promise<Plan> {
  const tracker = createTracker(session, "plan");
  const executor = new ToolExecutor(tracker, readOnlyAgentConfig(session.config));
  const maxSteps = session.config.maxSteps.plan;
  const system = instructionsFor(session, "plan", false);

  const tools = dedupeReadOnlyTools({
    ...createReadOnlyTools(executor),
    ...createWebTools(tracker, session.config.firecrawlApiKey, session.config.maxToolOutputChars),
  });

  const activity = options.showProgress === false ? undefined : new Activity();
  activity?.start("Researching the codebase…");

  try {
    const research = await runCancellable((signal) =>
      generateText({
        model: session.model(),
        tools,
        maxOutputTokens: 2000,
        maxRetries: AI_MAX_RETRIES,
        abortSignal: signal,
        stopWhen: stepCountIs(maxSteps),
        prepareStep: finishOnLastStep(maxSteps),
        system,
        prompt:
          `User goal:\n${goal}\n\n` +
          "Research what you need for this goal: list the folder, then read each relevant file ONCE. " +
          "When you understand the code, stop calling tools and write short research notes (what exists, what must change).",
        onStepFinish: (step) => {
          for (const tc of step.toolCalls ?? []) {
            activity?.log(`${chalk.green("✓")} ${chalk.bold(String(tc.toolName))} ${chalk.dim(JSON.stringify(tc.input).slice(0, 120))}`);
          }
        },
      }),
    );

    const results = research.steps.flatMap((s) => (s.toolResults ?? []) as unknown as ToolResultLike[]);
    const findings = digestFindings(results, research.text ?? "");

    activity?.update("Writing the plan…");
    const model = wrapLanguageModel({
      model: session.model() as Parameters<typeof wrapLanguageModel>[0]["model"],
      middleware: extractJsonMiddleware(),
    });

    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await runCancellable((signal) =>
          generateText({
            model,
            maxOutputTokens: 4000,
            maxRetries: AI_MAX_RETRIES,
            abortSignal: signal,
            system,
            prompt: WRITE_PLAN_PROMPT(goal, findings),
            output: Output.object({ schema: planSchema }),
          }),
        );
        const plan = toPlan(goal, planSchema.parse(result.output));
        activity?.stop(chalk.dim(`Plan drafted (${plan.steps.length} steps).`));
        return plan;
      } catch (e) {
        if (e instanceof RunCancelledError) throw e;
        lastError = e;
      }
    }
    throw lastError;
  } catch (e) {
    activity?.fail(e instanceof RunCancelledError ? "Cancelled." : "Planning failed.");
    throw e;
  }
}
