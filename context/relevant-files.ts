/**
 * Smart file finder: for bigger projects, pick the files most related to a request so the AI reads
 * the right ones first. Simple keyword scoring over file paths and contents — no AI call, no network.
 * Shared by the CLI and the dashboard (services/relevantFiles.js).
 */

export interface FinderSource {
  /** All project files (relative paths). */
  list: () => string[];
  /** File text, or null/undefined when it can't be read. */
  read: (p: string) => string | null | undefined;
}

export interface RelevantFile {
  path: string;
  score: number;
  why: string;
}

const STOP = new Set(
  (
    "the and for with this that from into your you are was were will would should could can please make add create update change fix " +
    "file files code page project new use using want need just also some all any each one two get set put show remove delete " +
    "karo kar karna kardo kro krdo mein me main hai hain ko ki ka ke se par pe aur bhi yeh ye wo woh isme usme jo kya kaise ek do " +
    "banao bana banana chahiye chahta chahiye lagao laga hatao badlo"
  ).split(/\s+/),
);

const TEXT_EXT = /\.(html?|css|scss|less|m?js|cjs|jsx|tsx?|json|md|vue|svelte|py|php|ejs|hbs|txt|ya?ml|xml|sql|java|cs|go|rb)$/i;
const SKIP_PATH = /(^|\/)(node_modules|dist|build|\.git|vendor|coverage|\.next|out)\//;

/** Lower-case keywords from a request; splits camelCase, snake_case and kebab-case. */
export function keywords(text: string): string[] {
  const words = String(text)
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9ऀ-ॿ]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w));
  const out = new Set<string>();
  for (const w of words) {
    out.add(w);
    if (w.length > 4 && w.endsWith("s")) out.add(w.slice(0, -1)); // buttons -> button
  }
  return [...out].slice(0, 20);
}

function pathWords(p: string): string[] {
  return p.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function count(hay: string, needle: string, cap: number): number {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i !== -1 && n < cap) {
    n++;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

/**
 * The most relevant files for a request (best first). Returns [] for small projects, where the file
 * tree in the brief is enough, or when nothing matches.
 */
export function findRelevantFiles(request: string, src: FinderSource, opts: { limit?: number; minFiles?: number; maxScan?: number } = {}): RelevantFile[] {
  const limit = opts.limit ?? 8;
  const files = src.list().filter((p) => !SKIP_PATH.test(p));
  if (files.length < (opts.minFiles ?? 25)) return [];
  const terms = keywords(request);
  if (!terms.length) return [];
  const scored: RelevantFile[] = [];
  for (const p of files.slice(0, opts.maxScan ?? 600)) {
    const pw = pathWords(p);
    const base = pw.slice(-2).join(" ");
    let score = 0;
    const hits: string[] = [];
    for (const t of terms) {
      if (base.includes(t)) { score += 8; hits.push(`name:${t}`); }
      else if (pw.some((w) => w.includes(t))) { score += 4; hits.push(`path:${t}`); }
    }
    if (TEXT_EXT.test(p)) {
      const text = src.read(p);
      if (typeof text === "string" && text.length <= 300_000) {
        const lower = text.toLowerCase();
        for (const t of terms) {
          const c = count(lower, t, 20);
          if (c) { score += Math.min(6, 1 + Math.log2(c + 1)); if (!hits.includes(`name:${t}`)) hits.push(t); }
        }
      }
    }
    if (score > 0) scored.push({ path: p, score: Math.round(score * 10) / 10, why: [...new Set(hits.map((h) => h.replace(/^(name|path):/, "")))].slice(0, 4).join(", ") });
  }
  return scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
}

/** A short block for the prompt ("" when nothing was found). */
export function relevantFilesBlock(found: RelevantFile[]): string {
  if (!found.length) return "";
  return [
    "# Files that look related to this request (found by searching the project)",
    ...found.map((f) => `- ${f.path}  (matches: ${f.why})`),
    "Read the ones you need first; they are a hint, not a limit.",
  ].join("\n");
}
