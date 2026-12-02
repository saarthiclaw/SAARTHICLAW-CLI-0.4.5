import fs from "node:fs";
import path from "node:path";
import { isSecretPath } from "../modes/agent/path-safety";
import type { ProjectSnapshot } from "./client";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".cache", "coverage", ".saarthiclaw", ".test-build"]);

function readText(root: string, name: string): string | null {
  try {
    return fs.readFileSync(path.join(root, name), "utf8");
  } catch {
    return null;
  }
}

function exists(root: string, name: string): boolean {
  try {
    return fs.statSync(path.join(root, name)).isFile();
  } catch {
    return false;
  }
}

/**
 * What the Admin's terminal shares with the dashboard: name, scripts,
 * dependency names, README excerpt, a shallow file list and the health
 * signals. Never file contents beyond the README excerpt, never secret files.
 */
export function projectSnapshot(root: string): ProjectSnapshot {
  let pkg: { name?: string; version?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
  try {
    pkg = JSON.parse(readText(root, "package.json") ?? "{}");
  } catch {
    pkg = {};
  }
  const readme = readText(root, "README.md") ?? readText(root, "readme.md") ?? "";
  const dependencies = Object.keys(pkg.dependencies ?? {});
  const devDependencies = Object.keys(pkg.devDependencies ?? {});
  const scripts: Record<string, string> = {};
  for (const [k, v] of Object.entries(pkg.scripts ?? {})) if (typeof v === "string") scripts[k] = v;

  const lines: string[] = [];
  const walk = (dir: string, depth: number, prefix: string, relDir: string) => {
    if (depth > 3 || lines.length >= 300) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries = entries
      .filter((e) => !SKIP_DIRS.has(e.name) && !(e.isDirectory() && e.name.startsWith(".")) && !isSecretPath(relDir ? `${relDir}/${e.name}` : e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (lines.length >= 300) return;
      lines.push(`${prefix}├─ ${e.name}${e.isDirectory() ? "/" : ""}`);
      if (e.isDirectory() && !e.isSymbolicLink()) walk(path.join(dir, e.name), depth + 1, `${prefix}│  `, relDir ? `${relDir}/${e.name}` : e.name);
    }
  };
  walk(root, 1, "", "");

  return {
    name: (pkg.name || path.basename(root)).slice(0, 120),
    rootPath: root,
    techStack: { version: pkg.version || "1.0.0", scripts, dependencies, devDependencies },
    signals: {
      hasReadme: Boolean(readme),
      hasTestScript: Boolean(scripts.test),
      hasBuildScript: Boolean(scripts.build),
      hasTypeScript: exists(root, "tsconfig.json"),
      hasLockfile: ["package-lock.json", "bun.lockb", "bun.lock", "yarn.lock", "pnpm-lock.yaml"].some((f) => exists(root, f)),
      hasGitignore: exists(root, ".gitignore"),
      hasEnvExample: exists(root, ".env.example"),
      dependencyCount: dependencies.length + devDependencies.length,
    },
    readmeExcerpt: readme.slice(0, 1500),
    fileTree: lines.join("\n"),
  };
}
