import chalk from "chalk";
import { ConfigError } from "../config";
import { mapAiError } from "../ai";
import { NonInteractiveError } from "../tui/prompter";
import { PathSafetyError } from "../modes/agent/path-safety";

/** Errors whose message is already user-facing (no stack trace needed). */
export class UserFacingError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = "UserFacingError";
  }
}

function looksLikeAiError(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const name = (e as { name?: string }).name ?? "";
  return name.startsWith("AI_") || name === "MissingApiKeyError" || "statusCode" in e;
}

/** Print a friendly message for any error. Stack traces only with --debug. */
export function reportError(error: unknown, debug: boolean): void {
  let title: string;
  let hint: string | undefined;

  if (error instanceof UserFacingError) {
    title = error.message;
    hint = error.hint;
  } else if (error instanceof ConfigError) {
    title = "Configuration problem";
    hint = `${error.message}\nFix the file above or re-run \`saarthiclaw init\`.`;
  } else if (error instanceof NonInteractiveError || error instanceof PathSafetyError) {
    title = error.message;
  } else if (looksLikeAiError(error)) {
    const f = mapAiError(error);
    title = f.title;
    hint = f.hint;
  } else {
    title = error instanceof Error ? error.message : String(error);
    hint = debug ? undefined : "Run again with --debug for details, or `saarthiclaw doctor` to check your setup.";
  }

  console.error(`\n${chalk.red("✖")} ${chalk.bold(title)}`);
  if (hint) for (const line of hint.split("\n")) console.error(chalk.dim(`  ${line}`));
  if (debug && error instanceof Error && error.stack) {
    console.error(chalk.dim(`\n${error.stack}`));
    const cause = (error as { cause?: unknown }).cause;
    if (cause) console.error(chalk.dim(`Caused by: ${cause instanceof Error ? cause.stack : String(cause)}`));
  }
  console.error("");
}
