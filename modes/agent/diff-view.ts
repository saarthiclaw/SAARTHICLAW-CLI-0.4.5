import { createTwoFilesPatch } from "diff";
import chalk from "chalk";
import type { ActionLog } from "./types";

export function formatPatch(filePath: string, before: string, after: string): string {
  return createTwoFilesPatch(filePath, filePath, before, after, "", "", { context: 3 });
}

export function composeBeforeAfter(sorted: ActionLog[]): { before: string; after: string } {
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;

  if (last.type === "file_delete") {
    return { before: first.type === "file_create" ? "" : (first.details.before ?? last.details.before ?? ""), after: "" };
  }

  const before = first.type === "file_create" ? "" : (first.details.before ?? "");
  const after = last.details.after ?? "";
  return { before, after };
}

/** Colourise a unified diff for the terminal (respects NO_COLOR via chalk). */
export function colorizePatch(patch: string, maxLines = 400): string {
  const lines = patch.replace(/\r\n?/g, "\n").split("\n");
  const body = lines.filter((l) => !l.startsWith("====") && l !== "\\ No newline at end of file");
  const shown = body.slice(0, maxLines).map((l) => {
    if (l.startsWith("+++") || l.startsWith("---")) return chalk.bold(l);
    if (l.startsWith("@@")) return chalk.cyan(l);
    if (l.startsWith("+")) return chalk.green(l);
    if (l.startsWith("-")) return chalk.red(l);
    return chalk.dim(l);
  });
  if (body.length > maxLines) shown.push(chalk.dim(`… ${body.length - maxLines} more diff lines`));
  return shown.join("\n");
}
