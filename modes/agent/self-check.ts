/**
 * Self-check: quick static checks on the files the AI just staged, before the human sees them.
 *  - JavaScript syntax (.js/.mjs/.cjs; JSX files are skipped)
 *  - JSON syntax (config files that allow comments are skipped)
 *  - HTML: unclosed or extra closing tags for structural elements
 *  - CSS: unbalanced { }
 *  - Broken local references: <link href>, <script src>, <img src>, <a href> to files, CSS url(),
 *    and relative JS imports/requires — must exist in the project (including staged changes).
 * No network, no project code is run. Shared by the CLI and the dashboard (services/selfCheck.js).
 */
import vm from "node:vm";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export interface CheckFile {
  path: string;
  content: string;
}
export interface Problem {
  path: string;
  line?: number;
  message: string;
}

const MAX_PROBLEMS = 15;
const MAX_CHECK_BYTES = 400_000;

function lineAt(text: string, index: number): number {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function looksLikeJsx(code: string): boolean {
  return /(^|[=(,:?&|]\s*|return\s*)<([A-Z][\w.]*|[a-z]+)(\s[^<>]*)?\/?>/m.test(code) && /<\/[A-Za-z][\w.]*>|\/>/.test(code);
}

/** node --check on a temp file (for ES modules, which vm.Script cannot parse). */
function nodeCheck(code: string, ext: ".mjs" | ".cjs"): { line?: number; message: string } | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-check-"));
  const file = path.join(dir, `check${ext}`);
  try {
    fs.writeFileSync(file, code);
    const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8", timeout: 8000, windowsHide: true });
    if (r.error || r.status === null) return null; // could not run the check: say nothing
    if (r.status === 0) return null;
    const err = String(r.stderr || "");
    const m = /SyntaxError: ([^\n]+)/.exec(err);
    const ln = new RegExp(`check\\${ext}:(\\d+)`).exec(err);
    return { line: ln ? Number(ln[1]) : undefined, message: `JavaScript syntax error: ${m ? m[1] : "the file does not parse"}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function checkJsSyntax(p: string, code: string): Problem | null {
  if (looksLikeJsx(code)) return null;
  if (/\.mjs$/i.test(p)) {
    const r = nodeCheck(code, ".mjs");
    return r ? { path: p, ...r } : null;
  }
  try {
    new vm.Script(code, { filename: "check.js" });
    return null;
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (/import statement|Unexpected token 'export'|import\.meta|Cannot use import|await is only valid|Unexpected reserved word/i.test(msg)) {
      const r = nodeCheck(code, ".mjs");
      return r ? { path: p, ...r } : null;
    }
    const ln = /check\.js:(\d+)/.exec(String((e as Error)?.stack ?? ""));
    return { path: p, line: ln ? Number(ln[1]) : undefined, message: `JavaScript syntax error: ${msg}` };
  }
}

export function checkJson(p: string, text: string): Problem | null {
  if (/(^|\/)(ts|js)config[^/]*\.json$|(^|\/)\.eslintrc\.json$|(^|\/)\.vscode\//i.test(p)) return null;
  if (!text.trim()) return null;
  try {
    JSON.parse(text);
    return null;
  } catch (e) {
    const msg = String((e as Error).message);
    const pos = /position (\d+)/.exec(msg);
    return { path: p, line: pos ? lineAt(text, Number(pos[1])) : undefined, message: `Invalid JSON: ${msg}` };
  }
}

const BLOCK_TAGS = ["html", "head", "body", "div", "section", "nav", "header", "footer", "main", "article", "aside", "form", "ul", "ol", "table", "thead", "tbody", "tr", "select", "textarea", "button", "a", "span", "script", "style", "label", "h1", "h2", "h3", "h4", "h5", "h6"];

export function checkHtmlTags(p: string, html: string): Problem[] {
  // Remove comments and the bodies of script/style/template (their content is not HTML).
  const text = html
    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(<(script|style|textarea)\b[^>]*>)([\s\S]*?)(<\/\2\s*>)/gi, (_m, open, _t, body, close) => open + String(body).replace(/[^\n]/g, " ") + close);
  const stack: Array<{ tag: string; index: number }> = [];
  const problems: Problem[] = [];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const tag = m[2]!.toLowerCase();
    if (!BLOCK_TAGS.includes(tag) || m[3] === "/") continue;
    if (!m[1]) {
      stack.push({ tag, index: m.index });
      continue;
    }
    const at = stack.map((s) => s.tag).lastIndexOf(tag);
    if (at === -1) {
      problems.push({ path: p, line: lineAt(text, m.index), message: `HTML: </${tag}> has no matching <${tag}>` });
      continue;
    }
    for (const open of stack.splice(at).slice(1)) {
      problems.push({ path: p, line: lineAt(text, open.index), message: `HTML: <${open.tag}> is never closed` });
    }
  }
  for (const open of stack) {
    if (["html", "head", "body"].includes(open.tag)) continue; // browsers close these; common in snippets
    problems.push({ path: p, line: lineAt(text, open.index), message: `HTML: <${open.tag}> is never closed` });
  }
  return problems.slice(0, 5);
}

export function checkCssBraces(p: string, css: string): Problem | null {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth < 0) return { path: p, line: lineAt(text, i), message: "CSS: extra closing }" };
    }
  }
  return depth > 0 ? { path: p, message: `CSS: ${depth} unclosed { block${depth === 1 ? "" : "s"}` } : null;
}

const SKIP_REF = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\?|\{\{|\$\{|<%|\{%)/i;

function resolveRef(from: string, ref: string): string | null {
  const clean = ref.split(/[?#]/)[0]!.trim();
  if (!clean || SKIP_REF.test(ref.trim())) return null;
  const joined = clean.startsWith("/") ? clean.slice(1) : path.posix.join(path.posix.dirname(from), clean);
  const norm = path.posix.normalize(joined);
  if (norm.startsWith("..")) return null; // outside the project: can't check
  return norm.replace(/^\.\//, "");
}

/** Only references that clearly point at a file (have an extension), to avoid false alarms on routes. */
function hasExt(p: string): boolean {
  return /\.[a-z0-9]{1,6}$/i.test(p);
}

export function checkReferences(file: CheckFile, exists: (p: string) => boolean): Problem[] {
  const out: Problem[] = [];
  const add = (index: number, ref: string, kind: string) => {
    const target = resolveRef(file.path, ref);
    if (target === null) return;
    const rootAbs = ref.trim().startsWith("/");
    if (kind !== "import" && !hasExt(target) && !target.endsWith("/")) return;
    const candidates =
      kind === "import"
        ? ["", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json", "/index.js", "/index.ts", "/index.jsx", "/index.tsx"].map((e) => target + e)
        : target.endsWith("/") || target === ""
          ? [`${target}index.html`]
          : [target];
    // Root-absolute paths ("/css/a.css") are often served from public/ or static/.
    const all = rootAbs ? [...candidates, ...candidates.map((c) => `public/${c}`), ...candidates.map((c) => `static/${c}`)] : candidates;
    if (all.some((c) => exists(c))) return;
    out.push({ path: file.path, line: lineAt(file.content, index), message: `Broken link: "${ref}" — no such file in the project` });
  };

  const text = file.content;
  if (/\.(html?|php|ejs|hbs)$/i.test(file.path)) {
    const re = /<(link|script|img|a|source|iframe|video|audio)\b[^>]*?\s(href|src)\s*=\s*["']([^"']+)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) add(m.index, m[3]!, m[1]!.toLowerCase());
  }
  if (/\.(css|scss|less|html?)$/i.test(file.path)) {
    const re = /url\(\s*["']?([^"')]+)["']?\s*\)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) add(m.index, m[1]!, "url");
  }
  if (/\.(m?js|cjs|jsx|tsx?)$/i.test(file.path)) {
    const re = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) add(m.index, m[1]!, "import");
  }
  return out.slice(0, 5);
}

/** Run every check on the given (created or edited) files. */
export function selfCheck(files: CheckFile[], exists: (p: string) => boolean): Problem[] {
  const problems: Problem[] = [];
  for (const f of files) {
    if (problems.length >= MAX_PROBLEMS) break;
    if (typeof f.content !== "string" || f.content.length > MAX_CHECK_BYTES) continue;
    const p = f.path;
    if (/\.(m?js|cjs)$/i.test(p)) {
      const r = checkJsSyntax(p, f.content);
      if (r) problems.push(r);
    } else if (/\.json$/i.test(p)) {
      const r = checkJson(p, f.content);
      if (r) problems.push(r);
    } else if (/\.html?$/i.test(p)) {
      problems.push(...checkHtmlTags(p, f.content));
    } else if (/\.css$/i.test(p)) {
      const r = checkCssBraces(p, f.content);
      if (r) problems.push(r);
    }
    problems.push(...checkReferences(f, exists));
  }
  return problems.slice(0, MAX_PROBLEMS);
}

export function formatProblems(problems: Problem[]): string {
  return problems.map((p) => `- ${p.path}${p.line ? `:${p.line}` : ""} — ${p.message}`).join("\n");
}

/** The message sent to the agent when the self-check finds problems. */
export function fixRequest(problems: Problem[]): string {
  return [
    "An automatic self-check of your staged changes found these problems:",
    formatProblems(problems),
    "",
    "Fix them now with the file tools (edit_file / modify_file / create_file), keeping the rest of your changes.",
    "If a broken link points at a file the task needs, create that file; if the link is wrong, correct it.",
    "If an item is a false alarm (for example a file served from elsewhere), leave it and say so in one line.",
    "Then finish with a short summary.",
  ].join("\n");
}
