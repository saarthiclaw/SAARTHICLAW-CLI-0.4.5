import chalk from "chalk";
import type { Plan, PlanStep } from "./types";
import { renderTerminalMarkdown } from "../../tui/terminal-md";
import type { Prompter } from "../../tui/prompter";

const COMPLEXITY_COLOR: Record<NonNullable<PlanStep["complexity"]>, string> = {
  low: chalk.green("low"),
  medium: chalk.yellow("medium"),
  high: chalk.red("high"),
};

export function printPlan(plan: Plan): void {
  if (plan.researchSummary?.trim()) {
    console.log(chalk.bold("\n🔎 Research summary"));
    console.log(renderTerminalMarkdown(plan.researchSummary));
  }
  console.log(chalk.bold("\n📋 Generated plan\n"));
  for (const [i, s] of plan.steps.entries()) {
    const tag = s.complexity ? ` [${COMPLEXITY_COLOR[s.complexity]}]` : "";
    console.log(` ${chalk.cyan(`Step ${String(i + 1).padStart(2)}`)}. ${chalk.bold(s.title)}${tag}`);
    if (s.description) console.log(chalk.dim(`          ${s.description.replace(/\n+/g, " ").slice(0, 220)}`));
  }
  console.log();
}

/** Keep plan order, return only the steps whose ids were picked. */
export function filterSelectedSteps(plan: Plan, pickedIds: Iterable<string>): PlanStep[] {
  const set = new Set(pickedIds);
  return plan.steps.filter((s) => set.has(s.id));
}

export async function selectSteps(plan: Plan, prompter: Prompter): Promise<PlanStep[]> {
  const picked = await prompter.multiselect<string>({
    message: "Select steps to execute (space toggles, enter confirms)",
    options: plan.steps.map((s, i) => ({
      value: s.id,
      label: `${i + 1}. ${s.title}`,
      hint: s.complexity ?? "",
    })),
    initialValues: plan.steps.map((s) => s.id),
    required: false,
  });
  return filterSelectedSteps(plan, picked);
}

export function planToMarkdown(plan: Plan): string {
  const lines = [`# Plan`, "", `**Goal:** ${plan.goal.trim()}`, ""];
  if (plan.researchSummary?.trim()) lines.push("## Research summary", "", plan.researchSummary.trim(), "");
  lines.push("## Steps", "");
  for (const [i, s] of plan.steps.entries()) {
    lines.push(`### ${i + 1}. ${s.title}${s.complexity ? ` _(${s.complexity})_` : ""}`, "", s.description.trim(), "");
    if (s.hints?.length) {
      for (const h of s.hints) lines.push(`- ${h}`);
      lines.push("");
    }
  }
  return lines.join("\n");
}
