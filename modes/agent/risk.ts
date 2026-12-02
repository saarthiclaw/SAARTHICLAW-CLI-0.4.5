import path from "node:path";
import type { ActionLog, ActionType } from "./types";

export type RiskLevel = "low" | "medium" | "high";

export interface RiskAssessment {
  level: RiskLevel;
  reasons: string[];
}

const RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

export function maxRisk(levels: RiskLevel[]): RiskLevel {
  return levels.reduce<RiskLevel>((acc, l) => (RANK[l] > RANK[acc] ? l : acc), "low");
}

const DESTRUCTIVE: Array<[RegExp, string]> = [
  [/\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\b.*-f|-f\b.*-r|--recursive|--force)/i, "recursive/forced delete (rm -rf)"],
  [/\brm\s+-[a-z]*r/i, "recursive delete (rm -r)"],
  [/\bsudo\b|\bdoas\b|\brunas\b/i, "privilege escalation (sudo)"],
  [/\b(curl|wget|iwr|invoke-webrequest)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh|fish|pwsh|powershell|iex|python\d?|node)\b/i, "pipes a download straight into a shell"],
  [/\bchmod\s+(-[a-z]*R|--recursive)/i, "recursive permission change (chmod -R)"],
  [/\bchown\s+(-[a-z]*R|--recursive)/i, "recursive ownership change (chown -R)"],
  [/\bgit\s+push\b.*(--force\b|--force-with-lease\b|\s-f\b)/i, "force push"],
  [/\bgit\s+reset\s+--hard\b/i, "git reset --hard (discards work)"],
  [/\bgit\s+clean\s+-[a-z]*f/i, "git clean -f (deletes untracked files)"],
  [/\bgit\s+checkout\s+(--\s+)?\.(\s|$)/i, "git checkout . (discards changes)"],
  [/\bmkfs(\.\w+)?\b|\bdd\s+if=|\bformat\s+[a-z]:/i, "disk formatting / raw disk write"],
  [/>\s*\/dev\/(sd|nvme|disk)/i, "writes to a raw device"],
  [/\b(shutdown|reboot|halt|poweroff)\b/i, "shuts down or reboots the machine"],
  [/\b(del|erase)\s+.*\/[sq]\b/i, "recursive/quiet delete (del /s /q)"],
  [/\b(rd|rmdir)\s+.*\/s\b/i, "recursive directory delete (rmdir /s)"],
  [/\bremove-item\b.*-recurse/i, "recursive delete (Remove-Item -Recurse)"],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, "fork bomb"],
  [/\bnpm\s+(publish|unpublish)\b|\byarn\s+publish\b|\bpnpm\s+publish\b/i, "publishes a package"],
  [/\b(drop\s+database|drop\s+table|truncate\s+table)\b/i, "destructive database statement"],
];

const PATH_TOUCHING = /\b(rm|rmdir|rd|del|erase|mkdir|md|mv|move|cp|copy|touch|chmod|chown|remove-item|new-item)\b/i;

/** Absolute or `..` path tokens in a command that land outside the workspace. */
function outsideWorkspaceTargets(command: string, root: string): string[] {
  if (!PATH_TOUCHING.test(command)) return [];
  const tokens = command.match(/"[^"]*"|'[^']*'|[^\s;&|]+/g) ?? [];
  const out: string[] = [];
  for (const raw of tokens) {
    const t = raw.replace(/^["']|["']$/g, "");
    if (!t || t.startsWith("-")) continue;
    const looksPath =
      t.startsWith("/") ||
      t.startsWith("~") ||
      t.startsWith("..") ||
      /^[a-zA-Z]:[\\/]/.test(t) ||
      t.startsWith("\\\\") ||
      t.includes("/../") ||
      t.includes("\\..\\");
    if (!looksPath) continue;
    if (t.startsWith("~")) {
      out.push(t);
      continue;
    }
    const abs = path.resolve(root, t.replace(/\\/g, "/"));
    const rel = path.relative(path.resolve(root), abs);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || /^[a-zA-Z]:[\\/]/.test(t) && process.platform !== "win32") {
      out.push(t);
    }
  }
  return out;
}

/** Reasons a shell command is considered destructive (empty = none detected). */
export function analyzeShellCommand(command: string, root: string = process.cwd()): string[] {
  const reasons: string[] = [];
  for (const [re, why] of DESTRUCTIVE) {
    if (re.test(command) && !reasons.includes(why)) reasons.push(why);
  }
  if (reasons.includes("recursive/forced delete (rm -rf)")) {
    const i = reasons.indexOf("recursive delete (rm -r)");
    if (i !== -1) reasons.splice(i, 1);
  }
  const outside = outsideWorkspaceTargets(command, root);
  if (outside.length) reasons.push(`touches paths outside the workspace: ${outside.join(", ")}`);
  return reasons;
}

const BASE_RISK: Record<ActionType, RiskLevel> = {
  folder_create: "low",
  file_create: "low",
  code_analysis: "low",
  file_modify: "medium",
  file_delete: "high",
  shell_command: "high",
};

export function classifyAction(
  action: Pick<ActionLog, "type" | "details">,
  root: string = process.cwd(),
): RiskAssessment {
  const level = BASE_RISK[action.type];
  const reasons: string[] = [];
  if (action.type === "file_delete") reasons.push("deletes a file");
  if (action.type === "shell_command") {
    reasons.push("runs a shell command");
    reasons.push(...analyzeShellCommand(action.details.command ?? "", root));
  }
  return { level, reasons };
}

export function riskLabel(level: RiskLevel): string {
  return level.toUpperCase();
}
