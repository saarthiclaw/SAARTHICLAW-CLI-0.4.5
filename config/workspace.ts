import fs from "node:fs";
import path from "node:path";

/**
 * Walk upwards from `start` to the nearest directory that contains a
 * `package.json` or a `.git` entry. Falls back to `start` itself when no
 * marker is found before the filesystem root.
 */
export function findWorkspaceRoot(start: string = process.cwd()): string {
  const initial = path.resolve(start);
  let dir = initial;
  while (true) {
    if (
      fs.existsSync(path.join(dir, "package.json")) ||
      fs.existsSync(path.join(dir, ".git"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return initial;
    dir = parent;
  }
}

/** Resolve the workspace root, honouring an explicit `--cwd` override. */
export function resolveWorkspaceRoot(cwdFlag?: string): string {
  if (cwdFlag && cwdFlag.trim()) {
    const abs = path.resolve(cwdFlag.trim());
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`--cwd path is not a directory: ${abs}`);
    }
    return abs;
  }
  return findWorkspaceRoot(process.cwd());
}

/** The per-project SaarthiClaw folder (config, logs). */
export function projectStateDir(root: string): string {
  return path.join(root, ".saarthiclaw");
}
