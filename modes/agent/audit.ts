import fs from "node:fs";
import path from "node:path";
import { projectStateDir } from "../../config/workspace";
import type { ActionTracker, TrackerEvent, TrackerListener } from "./ActionTracker";
import { classifyAction, type RiskLevel } from "./risk";

export interface AuditEntry {
  timestamp: string;
  mode: string;
  event: TrackerEvent["kind"];
  type: string;
  path: string;
  risk: RiskLevel;
  status: string;
  reason?: string;
}

export function auditLogPath(root: string): string {
  return path.join(projectStateDir(root), "logs", "actions.jsonl");
}

/** Convert a tracker event to an audit entry. Never includes file contents or commands. */
export function toAuditEntry(event: TrackerEvent, root: string): AuditEntry {
  const a = event.action;
  const entry: AuditEntry = {
    timestamp: new Date().toISOString(),
    mode: event.mode,
    event: event.kind,
    type: a.type,
    path: a.type === "shell_command" ? "shell" : a.path,
    risk: classifyAction(a, root).level,
    status: a.status,
  };
  if (event.reason) entry.reason = event.reason.split("\n")[0]!.slice(0, 200);
  return entry;
}

/**
 * Subscriber that appends one JSON line per event to
 * `.saarthiclaw/logs/actions.jsonl`. Swap this for a database subscriber later.
 */
export function createAuditLogger(root: string, onError?: (e: unknown) => void): TrackerListener {
  const file = auditLogPath(root);
  let warned = false;
  return (event) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(toAuditEntry(event, root)) + "\n", "utf8");
    } catch (e) {
      if (!warned) {
        warned = true;
        onError?.(e);
      }
    }
  };
}

export function attachAuditLog(tracker: ActionTracker, root: string, onError?: (e: unknown) => void): () => void {
  return tracker.subscribe(createAuditLogger(root, onError));
}

export function readAuditLog(root: string, last?: number): AuditEntry[] {
  const file = auditLogPath(root);
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const entries: AuditEntry[] = [];
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line) as AuditEntry);
    } catch {
      // skip corrupt lines
    }
  }
  return last && last > 0 ? entries.slice(-last) : entries;
}
