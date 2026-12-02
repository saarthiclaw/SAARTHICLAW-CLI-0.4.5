import chalk from "chalk";
import { generateText, type LanguageModel } from "ai";
import { Activity } from "../../tui/ui";
import { runCancellable, RunCancelledError } from "../../tui/signals";

/**
 * Agent mode only: internal prompt engineering. Before the agent runs, the model turns a short or
 * vague request into a precise task using the project brief. The refined text is never shown to the
 * user; any failure, or a request that is already clear, keeps the original request.
 * (Same rules as the dashboard's services/workspaceAgent.js.)
 */
export const REFINE_SYSTEM = [
  "You are the prompt engineer inside SaarthiClaw, an AI coding assistant. A developer typed a request for the coding agent.",
  "Rewrite it into a clear, precise task for the agent, using the project brief below. Rules:",
  "- Keep the developer's intent exactly. Never add features, pages, libraries or scope they did not ask for.",
  "- Resolve vagueness with the safest, most conventional choice for THIS project, and say it explicitly. Example: a login system in a multi-page site gets its own page (e.g. login.html) plus a link/button on the existing pages; the existing landing page content is not replaced.",
  "- Name the files to create or change (from the file tree) and say what must NOT be changed (existing content, design, unrelated files).",
  "- Follow the project's existing stack, file layout and styling. Mention limits honestly (e.g. a frontend-only login is not real security without a backend).",
  "- Write the task in English, as short bullet points, max ~200 words. Do not write code. Do not ask questions.",
  "- If the request is already specific and complete, reply with exactly: KEEP",
  "Reply with ONLY the rewritten task (or KEEP).",
].join("\n");

const REFINE_TIMEOUT_MS = 25_000;

/** The agent sees the developer's own words first; the refined task only adds detail. */
export function withRefinedTask(task: string, refined: string | null): string {
  if (!refined) return task;
  return [task, "", "---", "Detailed task (prepared from the project context; the request above has priority if anything conflicts):", refined].join("\n");
}

/** Clean the refiner's answer: null means "use the original request". */
export function parseRefined(text: string | undefined): string | null {
  const t = String(text ?? "").trim();
  if (!t || /^KEEP\.?$/i.test(t) || t.length < 20) return null;
  return t.slice(0, 3000);
}

/** One model call, no tools. Returns null on KEEP, timeout or any error (except Ctrl+C). */
export async function refineTask(model: LanguageModel, task: string, brief: string, signal?: AbortSignal): Promise<string | null> {
  const timeout = AbortSignal.timeout(REFINE_TIMEOUT_MS);
  const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const out = await generateText({
      model,
      system: REFINE_SYSTEM,
      prompt: ["# Project brief", brief, "", "# Developer request", task].join("\n"),
      maxOutputTokens: 700,
      maxRetries: 1,
      abortSignal,
    });
    return parseRefined(out.text);
  } catch (e) {
    if (signal?.aborted) throw new RunCancelledError();
    return null;
  }
}

/** refineTask with a spinner and Ctrl+C support. */
export async function refineWithProgress(model: LanguageModel, task: string, brief: string): Promise<string | null> {
  const activity = new Activity();
  activity.start("Understanding your request…");
  try {
    const refined = await runCancellable((signal) => refineTask(model, task, brief, signal));
    activity.stop(chalk.dim("Request understood."));
    return refined;
  } catch (e) {
    if (e instanceof RunCancelledError) { activity.fail("Cancelled."); throw e; }
    activity.stop(chalk.dim("Request understood."));
    return null;
  }
}
