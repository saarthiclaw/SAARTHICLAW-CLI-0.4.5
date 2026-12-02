import fs from "node:fs";
import path from "node:path";

function canonical(line: string): string {
  return line.trim().replace(/^\//, "").replace(/\/$/, "");
}

/**
 * Return `.gitignore` content that contains every entry in `entries`,
 * appending only the missing ones (never duplicating). `/.env`, `.env` and
 * `.env/` are treated as the same entry.
 */
export function ensureGitignoreEntries(source: string, entries: string[]): string {
  const existing = new Set(
    source
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map(canonical)
      .filter((l) => l && !l.startsWith("#")),
  );

  const missing: string[] = [];
  for (const entry of entries) {
    const c = canonical(entry);
    if (!existing.has(c)) {
      existing.add(c);
      missing.push(entry);
    }
  }
  if (missing.length === 0) return source;

  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  if (out.length && !out.endsWith("\n")) out += eol;
  if (out.length) out += eol;
  out += ["# SaarthiClaw (secrets + local state)", ...missing].join(eol) + eol;
  return out;
}

/** Ensure entries exist in `<root>/.gitignore`, creating the file if needed. Returns true if changed. */
export function ensureGitignore(root: string, entries: string[]): boolean {
  const file = path.join(root, ".gitignore");
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const next = ensureGitignoreEntries(current, entries);
  if (next === current) return false;
  fs.writeFileSync(file, next, "utf8");
  return true;
}
