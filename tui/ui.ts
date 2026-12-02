import chalk from "chalk";
import * as clack from "@clack/prompts";

// eslint-disable-next-line no-control-regex
const ANSI = /\x1B\[[0-9;]*[A-Za-z]/g;

export function visibleWidth(s: string): number {
  return [...s.replace(ANSI, "")].length;
}

function pad(s: string, width: number): string {
  return s + " ".repeat(Math.max(0, width - visibleWidth(s)));
}

/** Render a simple aligned table (no external deps). */
export function renderTable(headers: string[], rows: string[][], maxCellWidth = 60): string {
  const clipCell = (c: string) => {
    const plain = c.replace(ANSI, "");
    return [...plain].length > maxCellWidth ? `${[...plain].slice(0, maxCellWidth - 1).join("")}…` : c;
  };
  const cells = rows.map((r) => r.map(clipCell));
  const widths = headers.map((h, i) =>
    Math.max(visibleWidth(h), ...cells.map((r) => visibleWidth(r[i] ?? ""))),
  );
  const line = (r: string[]) => "  " + r.map((c, i) => pad(c, widths[i]!)).join("  ");
  return [
    line(headers.map((h) => chalk.bold(h))),
    "  " + widths.map((w) => chalk.dim("─".repeat(w))).join("  "),
    ...cells.map(line),
  ].join("\n");
}

export const ui = {
  info: (msg: string) => console.log(chalk.cyan("ℹ"), msg),
  success: (msg: string) => console.log(chalk.green("✓"), msg),
  warn: (msg: string) => console.log(chalk.yellow("⚠"), msg),
  error: (msg: string) => console.error(chalk.red("✖"), msg),
  dim: (msg: string) => console.log(chalk.dim(msg)),
  heading: (msg: string) => console.log("\n" + chalk.bold(msg) + "\n"),
};

/**
 * A spinner that can safely interleave log lines (it pauses while printing).
 * Falls back to plain stderr lines when stdout is not a TTY.
 */
export class Activity {
  private spin: ReturnType<typeof clack.spinner> | undefined;
  private message = "";
  private running = false;
  private readonly tty = Boolean(process.stdout.isTTY);

  start(message: string): void {
    this.message = message;
    this.running = true;
    if (this.tty) {
      this.spin = clack.spinner({ indicator: "timer" });
      this.spin.start(message);
    } else {
      process.stderr.write(chalk.dim(`… ${message}\n`));
    }
  }

  update(message: string): void {
    this.message = message;
    if (this.tty && this.spin && this.running) this.spin.message(message);
  }

  log(line: string): void {
    if (this.tty && this.spin && this.running) {
      this.spin.clear();
      console.log(line);
      this.spin = clack.spinner({ indicator: "timer" });
      this.spin.start(this.message);
    } else {
      console.log(line);
    }
  }

  stop(finalMessage?: string): void {
    if (!this.running) return;
    this.running = false;
    if (this.tty && this.spin) {
      if (finalMessage) this.spin.stop(finalMessage);
      else this.spin.clear();
    } else if (finalMessage) {
      process.stderr.write(chalk.dim(`${finalMessage}\n`));
    }
    this.spin = undefined;
  }

  fail(message: string): void {
    if (!this.running) return;
    this.running = false;
    if (this.tty && this.spin) this.spin.error(message);
    else process.stderr.write(chalk.red(`${message}\n`));
    this.spin = undefined;
  }
}
