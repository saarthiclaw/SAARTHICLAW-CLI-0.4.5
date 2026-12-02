import fs from "node:fs";
import path from "node:path";

/**
 * Project rules: short instructions the AI follows on every request, with any provider.
 * - Team projects: the rules from the dashboard (Settings → AI project rules), sent by `whoami`.
 *   The dashboard also learns rules from the reasons given when a change is rejected.
 * - Any project: `.saarthiclaw/rules.md` in the project folder, one rule per line.
 */
export const LOCAL_RULES_FILE = path.join(".saarthiclaw", "rules.md");
const MAX_RULES = 30;
const MAX_LEN = 200;

/** Rules from `.saarthiclaw/rules.md` (lines; "- ", "* " or "1. " prefixes and # headings ignored). */
export function readLocalRules(root: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, LOCAL_RULES_FILE), "utf8");
  } catch {
    return [];
  }
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("<!--"))
    .map((l) => l.replace(/^([-*•]|\d+[.)])\s+/, "").trim().slice(0, MAX_LEN))
    .filter(Boolean);
}

/** Team rules first, then local ones; duplicates removed; capped. */
export function mergeRules(team: string[] = [], local: string[] = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of [...team, ...local]) {
    const key = r.toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, " ").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out.slice(0, MAX_RULES);
}

/** The block added to the system instructions ("" when there are no rules). */
export function rulesBlock(rules: string[]): string {
  if (!rules.length) return "";
  return ["# Project rules (set by this team — always follow them; they override your own preferences)", ...rules.map((t, i) => `${i + 1}. ${t}`)].join("\n");
}
