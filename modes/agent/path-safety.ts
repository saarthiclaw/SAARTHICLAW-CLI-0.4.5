import fs from "node:fs";
import path from "node:path";

export class PathSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSafetyError";
  }
}

/**
 * Files and folders that tools can never read, list, write or delete,
 * regardless of user configuration.
 */
export const SECRET_PATTERNS = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  ".npmrc",
  ".yarnrc.yml",
  ".pypirc",
  ".netrc",
  ".pgpass",
  ".ssh",
  ".aws",
  ".saarthiclaw",
];

/** Convert any user/model supplied path to forward slashes. */
export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

const regexCache = new Map<string, RegExp>();

/** Convert a simple glob (`*`, `?`, `**`) to a RegExp. Case-insensitive. */
export function globToRegExp(glob: string): RegExp {
  const cached = regexCache.get(glob);
  if (cached) return cached;
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  const out = new RegExp(`^${re}$`, "i");
  regexCache.set(glob, out);
  return out;
}

/**
 * Does `relPosix` (a workspace-relative path with forward slashes) match
 * `pattern`? Patterns without a slash match any single path segment
 * (gitignore-like); patterns with a slash match the path or a prefix of it.
 */
export function matchesPattern(relPosix: string, pattern: string): boolean {
  const p = toPosix(pattern).replace(/^\.\//, "").replace(/\/$/, "");
  if (!p) return false;
  const norm = relPosix.replace(/^\.\//, "");
  const segments = norm.split("/").filter((s) => s && s !== ".");
  if (!p.includes("/")) {
    const re = globToRegExp(p);
    return segments.some((s) => re.test(s));
  }
  const re = globToRegExp(p);
  for (let i = 1; i <= segments.length; i++) {
    if (re.test(segments.slice(0, i).join("/"))) return true;
  }
  return false;
}

export function isSecretPath(relPosix: string): boolean {
  return SECRET_PATTERNS.some((p) => matchesPattern(relPosix, p));
}

export function isExcludedPath(relPosix: string, patterns: string[]): boolean {
  return patterns.some((p) => matchesPattern(relPosix, p));
}

function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

let realRootCache: { root: string; real: string } | undefined;

function realRootOf(rootAbs: string): string {
  if (realRootCache?.root === rootAbs) return realRootCache.real;
  const real = fs.realpathSync(rootAbs);
  realRootCache = { root: rootAbs, real };
  return real;
}

/**
 * Resolve a model-supplied path against the workspace root and enforce the
 * jail: rejects `..` escapes, absolute paths outside the root, Windows drive
 * paths on POSIX, NUL bytes, and symlinks (anywhere along the path) that
 * resolve outside the root.
 */
export function resolveInsideRoot(root: string, input: string): string {
  if (typeof input !== "string") throw new PathSafetyError("Path must be a string");
  if (input.includes("\0")) throw new PathSafetyError("Path contains a NUL byte");

  let p = toPosix(input.trim());
  if (!p) p = ".";

  const rootAbs = path.resolve(root);

  if (process.platform !== "win32" && (/^[a-zA-Z]:\//.test(p) || p.startsWith("//"))) {
    throw new PathSafetyError(`Path escapes workspace: ${input}`);
  }

  const abs = path.resolve(rootAbs, p);
  if (!isInside(rootAbs, abs)) {
    throw new PathSafetyError(`Path escapes workspace: ${input}`);
  }

  // Symlink check: resolve the deepest existing ancestor (or the path itself).
  const realRoot = realRootOf(rootAbs);
  let probe = abs;
  while (!lexists(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  let realProbe: string;
  try {
    realProbe = fs.realpathSync(probe);
  } catch {
    throw new PathSafetyError(`Path is a dangling symlink: ${input}`);
  }
  if (!isInside(realRoot, realProbe)) {
    throw new PathSafetyError(`Path resolves outside workspace via symlink: ${input}`);
  }

  return abs;
}

/** Workspace-relative POSIX form of an absolute path inside the root. */
export function relativePosix(root: string, abs: string): string {
  const rel = path.relative(path.resolve(root), abs);
  return rel ? toPosix(rel) : ".";
}
