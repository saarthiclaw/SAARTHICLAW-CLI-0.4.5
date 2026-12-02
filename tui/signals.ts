import chalk from "chalk";

/** Thrown when a running AI task is cancelled with Ctrl+C. */
export class RunCancelledError extends Error {
  constructor() {
    super("Run cancelled");
    this.name = "RunCancelledError";
  }
}

let activeAbort: AbortController | undefined;
let installed = false;

export function restoreCursor(): void {
  if (process.stdout.isTTY) process.stdout.write("\x1B[?25h");
}

export function goodbye(): void {
  restoreCursor();
  process.stdout.write(chalk.dim("\n👋 Goodbye from SaarthiClaw!\n"));
}

/**
 * Global SIGINT/SIGTERM handling. While a cancellable task runs, Ctrl+C
 * aborts that task (and the caller discards staged changes). Otherwise the
 * process says goodbye and exits with code 0.
 */
export function installSignalHandlers(): void {
  if (installed) return;
  installed = true;
  const handler = (signal: NodeJS.Signals) => {
    if (activeAbort && !activeAbort.signal.aborted) {
      activeAbort.abort();
      if (signal === "SIGINT") {
        process.stdout.write(chalk.yellow("\n⏹  Cancelling… (press Ctrl+C again to quit)\n"));
      }
      return;
    }
    goodbye();
    process.exit(0);
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  process.on("exit", restoreCursor);
}

/** Run `fn` with an AbortSignal tied to Ctrl+C. Abort surfaces as RunCancelledError. */
export async function runCancellable<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const previous = activeAbort;
  activeAbort = controller;
  try {
    return await fn(controller.signal);
  } catch (e) {
    if (controller.signal.aborted) throw new RunCancelledError();
    throw e;
  } finally {
    activeAbort = previous;
  }
}

/** Resolve when Ctrl+C is pressed (used by long-running modes such as Telegram). */
export function waitForInterrupt(): { promise: Promise<void>; dispose: () => void } {
  const controller = new AbortController();
  const previous = activeAbort;
  activeAbort = controller;
  let dispose = () => {};
  const promise = new Promise<void>((resolve) => {
    const onAbort = () => resolve();
    controller.signal.addEventListener("abort", onAbort, { once: true });
    dispose = () => {
      controller.signal.removeEventListener("abort", onAbort);
      if (activeAbort === controller) activeAbort = previous;
    };
  });
  return { promise, dispose };
}

/** Test helper: simulate Ctrl+C on the active task. */
export function abortActiveRun(): boolean {
  if (!activeAbort || activeAbort.signal.aborted) return false;
  activeAbort.abort();
  return true;
}
