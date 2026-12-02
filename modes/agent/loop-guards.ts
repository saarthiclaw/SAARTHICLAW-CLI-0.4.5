import type { ToolSet } from "ai";

/** Tools whose results never change during a read-only run, so repeats are pure waste. */
const READ_ONLY = new Set(["read_file", "list_files", "search_files", "analyze_codebase", "list_skills", "read_skill"]);

export const REPEAT_NOTE =
  "You already made this exact call and its result has not changed (see the earlier result). " +
  "Do not repeat calls — use what you have and move on to your answer.";

/**
 * Wrap read-only tools so an identical repeated call returns a short reminder
 * instead of the full output. Stops weaker models from looping on the same files.
 * Only use for read-only runs (Ask, planning research): in Agent mode a file can
 * legitimately change between two reads.
 */
export function dedupeReadOnlyTools<T extends ToolSet>(tools: T): T {
  const seen = new Set<string>();
  const out: Record<string, unknown> = {};
  for (const [name, t] of Object.entries(tools)) {
    const exec = (t as { execute?: (input: unknown, opts: unknown) => unknown }).execute;
    if (!READ_ONLY.has(name) || !exec) {
      out[name] = t;
      continue;
    }
    out[name] = {
      ...t,
      execute: async (input: unknown, opts: unknown) => {
        const key = `${name}:${JSON.stringify(input)}`;
        if (seen.has(key)) return REPEAT_NOTE;
        seen.add(key);
        return exec(input, opts);
      },
    };
  }
  return out as T;
}

/**
 * prepareStep hook: on the final allowed step, disable tools so the model has
 * to write its answer instead of running out of steps mid-research.
 */
export function finishOnLastStep(maxSteps: number) {
  return ({ stepNumber }: { stepNumber: number }) =>
    stepNumber >= maxSteps - 1 ? { toolChoice: "none" as const, activeTools: [] as never[] } : {};
}
