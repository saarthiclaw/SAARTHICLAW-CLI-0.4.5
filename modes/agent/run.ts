import chalk from "chalk";
import type { ModelMessage, ToolLoopAgent, ToolSet } from "ai";
import { Activity } from "../../tui/ui";
import { runCancellable, RunCancelledError } from "../../tui/signals";
import type { ApplyResult } from "./tool-executor";

function preview(input: unknown, max = 140): string {
  let s: string;
  try {
    s = JSON.stringify(input) ?? "";
  } catch {
    s = String(input);
  }
  s = s.replace(/\s+/g, " ");
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

interface StepPart {
  type: string;
  toolName?: string;
  input?: unknown;
  error?: unknown;
}

/**
 * Run a ToolLoopAgent with a spinner, one progress line per tool call
 * (`✓ tool preview`), and Ctrl+C cancellation (throws RunCancelledError).
 */
export async function generateWithProgress<TOOLS extends ToolSet>(
  agent: ToolLoopAgent<never, TOOLS>,
  prompt: string | ModelMessage[],
  label: string,
): Promise<{ text: string }> {
  const activity = new Activity();
  activity.start(label);
  try {
    const result = await runCancellable((signal) =>
      agent.generate({
        ...(typeof prompt === "string" ? { prompt } : { messages: prompt }),
        abortSignal: signal,
        onStepFinish: (step) => {
          const parts = (step.content ?? []) as unknown as StepPart[];
          for (const part of parts) {
            if (part.type === "tool-call") {
              activity.log(`${chalk.green("✓")} ${chalk.bold(String(part.toolName))} ${chalk.dim(preview(part.input))}`);
            } else if (part.type === "tool-error") {
              const msg = part.error instanceof Error ? part.error.message : String(part.error);
              activity.log(`${chalk.yellow("✗")} ${chalk.bold(String(part.toolName))} ${chalk.dim(preview(msg, 160))}`);
            }
          }
        },
      }),
    );
    activity.stop(chalk.dim("Done thinking."));
    return { text: result.text ?? "" };
  } catch (e) {
    activity.fail(e instanceof RunCancelledError ? "Cancelled." : "The AI run failed.");
    throw e;
  }
}

/** Print the outcome of applying approved changes. */
export function reportApply(result: ApplyResult): void {
  for (const s of result.shell) {
    const head = s.ok ? chalk.green(`$ ${s.command}`) : chalk.red(`$ ${s.command}  (exit ${s.exitCode ?? "?"})`);
    console.log(`\n${head}`);
    if (s.output) console.log(chalk.dim(s.output));
  }
  if (result.errors.length) {
    console.log(chalk.red("\nSome operations reported errors:"));
    for (const e of result.errors) console.log(chalk.red(`  • ${e}`));
    if (result.rolledBack) console.log(chalk.yellow("  File changes were rolled back; your files are unchanged."));
    console.log("");
  } else {
    console.log(chalk.green(`\n✓ Applied ${result.applied} change${result.applied === 1 ? "" : "s"}.\n`));
  }
}
