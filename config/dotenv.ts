import fs from "node:fs";

/**
 * Minimal, dependency-free `.env` parser.
 *
 * Supports `KEY=value`, `KEY = value` (spaces around `=`), `export KEY=value`,
 * single/double quoted values, `\n` escapes inside double quotes, full-line
 * comments and trailing ` # comments` on unquoted values.
 */
export function parseDotenv(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = source.replace(/\r\n?/g, "\n").split("\n");

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;

    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;

    const key = m[1]!;
    let value = m[2] ?? "";

    if (value.startsWith('"')) {
      const end = findClosingQuote(value, '"');
      value = end === -1 ? value.slice(1) : value.slice(1, end);
      value = value
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    } else if (value.startsWith("'")) {
      const end = value.indexOf("'", 1);
      value = end === -1 ? value.slice(1) : value.slice(1, end);
    } else {
      const hash = value.search(/\s#/);
      if (hash !== -1) value = value.slice(0, hash);
      value = value.trim();
    }

    out[key] = value;
  }

  return out;
}

function findClosingQuote(value: string, quote: string): number {
  for (let i = 1; i < value.length; i++) {
    if (value[i] === "\\") {
      i++;
      continue;
    }
    if (value[i] === quote) return i;
  }
  return -1;
}

export function readDotenvFile(file: string): Record<string, string> | undefined {
  if (!fs.existsSync(file)) return undefined;
  return parseDotenv(fs.readFileSync(file, "utf8"));
}

function formatValue(value: string): string {
  if (value === "") return "";
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value;
  return JSON.stringify(value);
}

/**
 * Insert or update keys in `.env` content while preserving every other line
 * (comments, ordering, unrelated keys). Idempotent: applying the same updates
 * twice yields identical output. A value of `undefined` leaves the key alone.
 */
export function upsertDotenv(
  source: string,
  updates: Record<string, string | undefined>,
): string {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source === "" ? [] : source.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();

  const pending = new Map(
    Object.entries(updates).filter(
      (e): e is [string, string] => typeof e[1] === "string",
    ),
  );

  const result = lines.map((line) => {
    const m = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line);
    if (!m) return line;
    const key = m[2]!;
    if (!pending.has(key)) return line;
    const value = pending.get(key)!;
    pending.delete(key);
    return `${m[1]}${key}=${formatValue(value)}`;
  });

  for (const [key, value] of pending) {
    result.push(`${key}=${formatValue(value)}`);
  }

  return result.join(eol) + (result.length ? eol : "");
}

export function writeDotenvFile(
  file: string,
  updates: Record<string, string | undefined>,
): void {
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const next = upsertDotenv(current, updates);
  if (next !== current) fs.writeFileSync(file, next, "utf8");
}
