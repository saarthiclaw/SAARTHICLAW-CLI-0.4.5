import fs from "node:fs";
import path from "node:path";
import { isSecretPath } from "../modes/agent/path-safety";

export interface ContextBudgets {
  maxReadmeChars: number;
  maxTreeLines: number;
  maxTreeDepth: number;
  maxBriefChars: number;
}

export const DEFAULT_BUDGETS: ContextBudgets = {
  maxReadmeChars: 1500,
  maxTreeLines: 150,
  maxTreeDepth: 3,
  maxBriefChars: 8000,
};

const TREE_SKIP = new Set(["node_modules", ".git", "dist", "build", ".next", ".cache", "coverage", "out"]);

const STACK_HINTS: Array<[string, string]> = [
  ["typescript", "TypeScript"],
  ["react", "React"],
  ["next", "Next.js"],
  ["vue", "Vue"],
  ["nuxt", "Nuxt"],
  ["svelte", "Svelte"],
  ["@angular/core", "Angular"],
  ["express", "Express"],
  ["fastify", "Fastify"],
  ["koa", "Koa"],
  ["hono", "Hono"],
  ["@nestjs/core", "NestJS"],
  ["vite", "Vite"],
  ["webpack", "Webpack"],
  ["tailwindcss", "Tailwind CSS"],
  ["prisma", "Prisma"],
  ["@prisma/client", "Prisma"],
  ["mongoose", "Mongoose/MongoDB"],
  ["drizzle-orm", "Drizzle ORM"],
  ["jest", "Jest"],
  ["vitest", "Vitest"],
  ["mocha", "Mocha"],
  ["playwright", "Playwright"],
  ["@playwright/test", "Playwright"],
  ["electron", "Electron"],
  ["react-native", "React Native"],
  ["ai", "Vercel AI SDK"],
  ["telegraf", "Telegraf"],
];

const LOCKFILES = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"];

interface PackageJsonLite {
  name?: string;
  version?: string;
  description?: string;
  type?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function readPackageJson(root: string): PackageJsonLite | undefined {
  const file = path.join(root, "package.json");
  if (!fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as PackageJsonLite;
  } catch {
    return undefined;
  }
}

function readmeExcerpt(root: string, max: number): string | undefined {
  if (max <= 0) return undefined;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return undefined;
  }
  const name = entries.find((n) => /^readme(\.(md|markdown|txt|rst))?$/i.test(n));
  if (!name) return undefined;
  try {
    const fd = fs.openSync(path.join(root, name), "r");
    const buf = Buffer.alloc(Math.min(max * 4, 64 * 1024));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const text = buf.subarray(0, n).toString("utf8").replace(/\r\n?/g, "\n").trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
  } catch {
    return undefined;
  }
}

/** Shallow file tree, excluding heavy folders, dot-folders and secret files. */
export function buildFileTree(root: string, maxDepth: number, maxLines: number): string[] {
  const lines: string[] = [];
  let truncated = false;
  // One huge folder must not starve the rest of the tree.
  const maxPerDir = Math.max(5, Math.floor(maxLines / 6));

  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > maxDepth || truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const visible = entries
      .filter((ent) => {
        const relPath = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) return !TREE_SKIP.has(ent.name) && !ent.name.startsWith(".");
        return !isSecretPath(relPath);
      })
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    const indent = "  ".repeat(depth - 1);
    for (const [i, ent] of visible.entries()) {
      if (lines.length >= maxLines) {
        truncated = true;
        return;
      }
      if (i >= maxPerDir && depth > 1) {
        lines.push(`${indent}… ${visible.length - i} more`);
        return;
      }
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        lines.push(`${indent}${ent.name}/`);
        walk(path.join(dir, ent.name), relPath, depth + 1);
      } else {
        lines.push(`${indent}${ent.name}`);
      }
    }
  };

  if (maxDepth > 0 && maxLines > 0) walk(root, "", 1);
  if (truncated) lines.push("… (tree truncated)");
  return lines;
}

export function detectStack(pkg: PackageJsonLite | undefined, root: string): string[] {
  const hints = new Set<string>();
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  for (const [dep, label] of STACK_HINTS) if (dep in deps) hints.add(label);
  if (fs.existsSync(path.join(root, "tsconfig.json"))) hints.add("TypeScript");
  if (fs.existsSync(path.join(root, "pyproject.toml")) || fs.existsSync(path.join(root, "requirements.txt"))) hints.add("Python");
  if (fs.existsSync(path.join(root, "go.mod"))) hints.add("Go");
  if (fs.existsSync(path.join(root, "Cargo.toml"))) hints.add("Rust");
  if (fs.existsSync(path.join(root, "Dockerfile"))) hints.add("Docker");
  return [...hints];
}

/**
 * Build a compact, bounded description of the project for the model.
 * Never reads `.env` or any secret file.
 */
export function buildProjectBrief(root: string, budgets: Partial<ContextBudgets> = {}): string {
  const b = { ...DEFAULT_BUDGETS, ...budgets };
  const pkg = readPackageJson(root);
  const parts: string[] = [];

  parts.push("## Project");
  parts.push(`- Root folder: ${path.basename(root)}`);
  if (pkg) {
    parts.push(`- package.json: ${pkg.name ?? "(unnamed)"}${pkg.version ? `@${pkg.version}` : ""}${pkg.type ? ` (type: ${pkg.type})` : ""}`);
    if (pkg.description) parts.push(`- Description: ${pkg.description.slice(0, 200)}`);
    const scripts = Object.entries(pkg.scripts ?? {}).slice(0, 25);
    if (scripts.length) {
      parts.push("- Scripts:");
      for (const [k, v] of scripts) parts.push(`  - ${k}: ${v.slice(0, 120)}`);
    }
    const deps = Object.keys(pkg.dependencies ?? {});
    const dev = Object.keys(pkg.devDependencies ?? {});
    if (deps.length) parts.push(`- Dependencies (${deps.length}): ${deps.slice(0, 60).join(", ")}${deps.length > 60 ? ", …" : ""}`);
    if (dev.length) parts.push(`- Dev dependencies (${dev.length}): ${dev.slice(0, 40).join(", ")}${dev.length > 40 ? ", …" : ""}`);
  } else {
    parts.push("- No package.json found.");
  }

  const stack = detectStack(pkg, root);
  if (stack.length) parts.push(`- Detected stack: ${stack.join(", ")}`);
  const locks = LOCKFILES.filter((l) => fs.existsSync(path.join(root, l)));
  parts.push(`- Lockfile: ${locks.length ? locks.join(", ") : "none"}`);
  parts.push(`- Test script: ${pkg?.scripts?.test ? "yes" : "no"}`);

  const tree = buildFileTree(root, b.maxTreeDepth, b.maxTreeLines);
  if (tree.length) {
    parts.push("", `## File tree (depth ≤ ${b.maxTreeDepth})`, "```", ...tree, "```");
  }

  const readme = readmeExcerpt(root, b.maxReadmeChars);
  if (readme) parts.push("", "## README (excerpt)", readme);

  const brief = parts.join("\n");
  return brief.length > b.maxBriefChars ? `${brief.slice(0, b.maxBriefChars)}\n…(project brief truncated)` : brief;
}

/** All project files (relative POSIX paths), skipping heavy folders, dot-folders and secrets. Capped. */
export function listProjectFiles(root: string, max = 2000, maxDepth = 8): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > maxDepth || out.length >= max) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= max) return;
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!TREE_SKIP.has(ent.name) && !ent.name.startsWith(".")) walk(path.join(dir, ent.name), relPath, depth + 1);
      } else if (ent.isFile() && !isSecretPath(relPath)) {
        out.push(relPath);
      }
    }
  };
  walk(root, "", 1);
  return out;
}

/** A project source for the smart file finder: plain reads (not logged), secrets never read. */
export function projectFileSource(root: string): { list: () => string[]; read: (p: string) => string | null } {
  return {
    list: () => listProjectFiles(root),
    read: (p: string) => {
      if (isSecretPath(p)) return null;
      try {
        const abs = path.join(root, p);
        const st = fs.statSync(abs);
        return st.isFile() && st.size <= 300_000 ? fs.readFileSync(abs, "utf8") : null;
      } catch {
        return null;
      }
    },
  };
}
