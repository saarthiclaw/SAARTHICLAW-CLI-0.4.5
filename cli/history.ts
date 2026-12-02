import chalk from "chalk";
import { auditLogPath, readAuditLog, type AuditEntry } from "../modes/agent/audit";
import { renderTable } from "../tui/ui";
import { riskBadge } from "../modes/agent/approval";

const EVENT_COLOR: Record<AuditEntry["event"], (s: string) => string> = {
  staged: chalk.cyan,
  approved: chalk.green,
  rejected: chalk.yellow,
  applied: chalk.green.bold,
  failed: chalk.red,
  submitted: chalk.magenta,
};

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** `saarthiclaw history [--last N]` — pretty-print the audit trail. */
export function runHistory(root: string, last: number): number {
  const entries = readAuditLog(root, last);
  if (entries.length === 0) {
    console.log(chalk.dim(`\nNo history yet (${auditLogPath(root)}).\n`));
    return 0;
  }
  const rows = entries.map((e) => [
    fmtTime(e.timestamp),
    e.mode,
    (EVENT_COLOR[e.event] ?? ((s: string) => s))(e.event),
    e.type.replace(/_/g, " "),
    e.path,
    riskBadge(e.risk),
  ]);
  console.log(chalk.bold(`\n📜 Last ${entries.length} audit event${entries.length === 1 ? "" : "s"}\n`));
  console.log(renderTable(["Time", "Mode", "Event", "Type", "Path", "Risk"], rows, 60));
  console.log(chalk.dim(`\nFull log: ${auditLogPath(root)}\n`));
  return 0;
}
