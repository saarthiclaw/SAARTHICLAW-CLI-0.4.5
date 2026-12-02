import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";

import type { AgentConfig, ActionLog } from "./types";
import type { ActionTracker } from "./ActionTracker";
import {
  isExcludedPath,
  isSecretPath,
  PathSafetyError,
  relativePosix,
  resolveInsideRoot,
  toPosix,
  globToRegExp,
} from "./path-safety";

const TEXT_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".mdx", ".css", ".scss",
  ".html", ".yml", ".yaml", ".toml", ".txt", ".py", ".go", ".rs", ".java", ".kt", ".rb",
  ".php", ".c", ".h", ".cpp", ".cs", ".sh", ".sql", ".vue", ".svelte", ".xml", ".ini", "",
]);

const MAX_LIST_ENTRIES = 2000;
const MAX_SEARCH_RESULTS = 500;
const SHELL_TIMEOUT_MS = 5 * 60 * 1000;

function isProbablyTextFile(filePath: string): boolean {
  return TEXT_EXT.has(path.extname(filePath).toLowerCase());
}

/** Truncate tool output so it never blows the model's context. */
export function clipOutput(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} characters]`;
}

export interface ShellResult {
  command: string;
  exitCode: number | null;
  ok: boolean;
  output: string;
}

export interface ApplyResult {
  errors: string[];
  applied: number;
  rolledBack: boolean;
  shell: ShellResult[];
}

interface Backup {
  abs: string;
  existed: boolean;
  content?: Buffer;
}

/**
 * Executes tool calls for the model. Read operations hit the disk (inside the
 * workspace jail); mutations are only *staged* in an overlay and recorded in
 * the ActionTracker until the human approves them.
 */
export class ToolExecutor {
  private overlay = new Map<string, string>();
  private deleted = new Set<string>();

  constructor(
    private readonly tracker: ActionTracker,
    private readonly config: AgentConfig,
  ) {}

  get root(): string {
    return this.config.codebasePath;
  }

  private readonly norm = (rel: string): string => {
    const abs = this.resolveSafe(rel);
    return relativePosix(this.config.codebasePath, abs);
  };

  private resolveSafe(rel: string): string {
    return resolveInsideRoot(this.config.codebasePath, rel);
  }

  private clip(text: string): string {
    return clipOutput(text, this.config.maxToolOutputChars);
  }

  private excluded(relPosix: string): boolean {
    return isSecretPath(relPosix) || isExcludedPath(relPosix, this.config.excludePatterns);
  }

  private assertAllowed(rel: string, op: string): string {
    const key = this.norm(rel);
    if (key !== "." && isSecretPath(key)) {
      throw new PathSafetyError(`${op}: access to secret/credential files is blocked: ${key}`);
    }
    if (key !== "." && isExcludedPath(key, this.config.excludePatterns)) {
      throw new PathSafetyError(`${op}: path is excluded by policy: ${key}`);
    }
    return key;
  }

  getEffectiveText(rel: string): string | undefined {
    const key = this.norm(rel);
    if (this.deleted.has(key)) return undefined;
    if (this.overlay.has(key)) return this.overlay.get(key);
    const abs = this.resolveSafe(rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return undefined;
    return fs.readFileSync(abs, "utf8");
  }

  readFile(rel: string): string {
    const key = this.assertAllowed(rel, "read_file");

    if (this.deleted.has(key)) throw new Error(`File is staged for deletion: ${key}`);
    if (this.overlay.has(key)) return this.clip(this.overlay.get(key)!);

    const abs = this.resolveSafe(rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`File not found: ${key}`);
    }
    const st = fs.statSync(abs);
    if (st.size > this.config.maxFileSizeToRead) {
      throw new Error(
        `File too large to read (${st.size} bytes > ${this.config.maxFileSizeToRead}): ${key}`,
      );
    }
    const text = fs.readFileSync(abs, "utf8");
    this.tracker.log({
      type: "code_analysis",
      path: key,
      details: { toolName: "read_file" },
      status: "executed",
    });
    return this.clip(text);
  }

  createFile(rel: string, content: string): string {
    if (!this.config.tools.allowFileCreation) throw new Error("File creation is disabled in this mode");
    const key = this.assertAllowed(rel, "create_file");
    if (key === ".") throw new Error("create_file: a file path is required");
    const abs = this.resolveSafe(rel);

    if ((fs.existsSync(abs) && !this.deleted.has(key)) || this.overlay.has(key)) {
      throw new Error(`create_file: already exists: ${key} (use modify_file instead)`);
    }

    this.deleted.delete(key);
    this.overlay.set(key, content);
    this.tracker.log({
      type: "file_create",
      path: key,
      details: { after: content, toolName: "create_file" },
      status: "pending",
    });
    return `Staged new file: ${key} (pending approval)`;
  }

  modifyFile(rel: string, content: string): string {
    if (!this.config.tools.allowFileModification) throw new Error("File modification is disabled in this mode");
    const key = this.assertAllowed(rel, "modify_file");
    const before = this.getEffectiveText(rel);
    if (before === undefined) throw new Error(`modify_file: file not found: ${key}`);
    if (before === content) return `No change: ${key} already has that content`;

    this.overlay.set(key, content);
    this.tracker.log({
      type: "file_modify",
      path: key,
      details: { before, after: content, toolName: "modify_file" },
      status: "pending",
    });
    return `Staged update: ${key} (pending approval)`;
  }

  deleteFile(rel: string): string {
    if (!this.config.tools.allowFileModification) throw new Error("File deletion is disabled in this mode");
    const key = this.assertAllowed(rel, "delete_file");
    const abs = this.resolveSafe(rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      throw new Error(`delete_file: ${key} is a directory (only files can be deleted)`);
    }
    const before = this.getEffectiveText(rel);
    if (before === undefined) throw new Error(`delete_file: file not found: ${key}`);

    this.overlay.delete(key);
    this.deleted.add(key);
    this.tracker.log({
      type: "file_delete",
      path: key,
      details: { before, toolName: "delete_file" },
      status: "pending",
    });
    return `Staged delete: ${key} (pending approval)`;
  }

  createFolder(rel: string): string {
    if (!this.config.tools.allowFolderCreation) throw new Error("Folder creation is disabled in this mode");
    const key = this.assertAllowed(rel, "create_folder");
    if (key === ".") throw new Error("create_folder: a folder path is required");
    const abs = this.resolveSafe(rel);
    if (fs.existsSync(abs)) {
      if (fs.statSync(abs).isDirectory()) return `Folder already exists: ${key}`;
      throw new Error(`create_folder: a file already exists at ${key}`);
    }
    this.tracker.log({
      type: "folder_create",
      path: key,
      details: { after: key, toolName: "create_folder" },
      status: "pending",
    });
    return `Staged folder: ${key} (pending approval)`;
  }

  listFiles(rel: string, recursive: boolean): string {
    const key = this.assertAllowed(rel || ".", "list_files");
    const abs = this.resolveSafe(rel || ".");
    if (!fs.existsSync(abs)) throw new Error(`list_files: not found: ${key}`);

    const lines: string[] = [];
    const walk = (dir: string, prefix: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (lines.length >= MAX_LIST_ENTRIES) return;
        const full = path.join(dir, ent.name);
        const relP = relativePosix(this.root, full);
        if (this.excluded(relP)) continue;
        if (ent.isDirectory()) {
          lines.push(`${prefix}${ent.name}/`);
          if (recursive) walk(full, `${prefix}${ent.name}/`);
        } else if (ent.isSymbolicLink()) {
          lines.push(`${prefix}${ent.name} -> (symlink)`);
        } else {
          lines.push(`${prefix}${ent.name}`);
        }
      }
    };

    if (fs.statSync(abs).isDirectory()) walk(abs, "");
    else lines.push(key);

    lines.sort();
    if (lines.length >= MAX_LIST_ENTRIES) lines.push(`…(stopped after ${MAX_LIST_ENTRIES} entries)`);
    const out = lines.join("\n");
    this.tracker.log({
      type: "code_analysis",
      path: key,
      details: { toolName: "list_files" },
      status: "executed",
    });
    return this.clip(out || "(empty)");
  }

  searchFiles(rootRel: string, globPattern: string, contentQuery?: string): string {
    const key = this.assertAllowed(rootRel || ".", "search_files");
    const rootAbs = this.resolveSafe(rootRel || ".");
    if (!fs.existsSync(rootAbs)) throw new Error(`search_files: root not found: ${key}`);

    const nameRe = globToRegExp(toPosix(globPattern || "*"));
    const results: string[] = [];

    const matchesContent = (full: string): boolean => {
      if (!contentQuery) return true;
      if (!isProbablyTextFile(full)) return false;
      try {
        const st = fs.statSync(full);
        if (st.size > this.config.maxFileSizeToRead) return false;
        resolveInsideRoot(this.root, relativePosix(this.root, full));
        return fs.readFileSync(full, "utf8").includes(contentQuery);
      } catch {
        return false;
      }
    };

    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (results.length >= MAX_SEARCH_RESULTS) return;
        const full = path.join(dir, ent.name);
        const relP = relativePosix(this.root, full);
        if (this.excluded(relP)) continue;
        if (ent.isDirectory()) {
          walk(full);
        } else if (nameRe.test(relP) || nameRe.test(ent.name)) {
          if (matchesContent(full)) results.push(relP);
        }
      }
    };

    if (fs.statSync(rootAbs).isDirectory()) walk(rootAbs);
    else results.push(key);

    const out = [...new Set(results)].sort().join("\n");
    this.tracker.log({
      type: "code_analysis",
      path: key,
      details: { toolName: "search_files" },
      status: "executed",
    });
    return this.clip(out || "(no matches)");
  }

  analyzeCodebase(rootRel: string): string {
    const key = this.assertAllowed(rootRel || ".", "analyze_codebase");
    const rootAbs = this.resolveSafe(rootRel || ".");
    if (!fs.existsSync(rootAbs)) throw new Error(`analyze_codebase: not found: ${key}`);

    let files = 0;
    let dirs = 0;
    let bytes = 0;
    const byExt = new Map<string, number>();

    const count = (full: string) => {
      files++;
      try {
        bytes += fs.statSync(full).size;
      } catch {
        // ignore unreadable entries
      }
      const ext = path.extname(full).toLowerCase() || "(none)";
      byExt.set(ext, (byExt.get(ext) ?? 0) + 1);
    };

    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (this.excluded(relativePosix(this.root, full))) continue;
        if (ent.isDirectory()) {
          dirs++;
          walk(full);
        } else if (ent.isFile()) {
          count(full);
        }
      }
    };

    if (fs.statSync(rootAbs).isDirectory()) walk(rootAbs);
    else count(rootAbs);

    const top = [...byExt.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([ext, n]) => `${ext}: ${n}`)
      .join(", ");
    const summary = [
      `Files: ${files} | Directories: ${dirs} | Size: ${(bytes / 1024).toFixed(1)} KiB`,
      `Extensions: ${top || "(none)"}`,
    ].join("\n");

    this.tracker.log({
      type: "code_analysis",
      path: key,
      details: { toolName: "analyze_codebase" },
      status: "executed",
    });
    return summary;
  }

  queueShell(command: string): string {
    if (!this.config.tools.allowShellExecution) {
      throw new Error(
        "Shell execution is disabled for this session. Ask the user to run the command themselves, " +
          "or they can restart with --allow-shell.",
      );
    }
    const cmd = command.trim();
    if (!cmd) throw new Error("execute_shell: empty command");
    this.tracker.log({
      type: "shell_command",
      path: "shell",
      details: { command: cmd, toolName: "execute_shell" },
      status: "pending",
    });
    return `Shell command queued (runs only if the user approves): ${cmd}`;
  }

  skillRoots(): string[] {
    return [
      ...this.config.skillsDirs,
      path.join(homedir(), ".cursor/skills-cursor"),
      path.join(homedir(), ".claude/skills"),
    ].map((r) => path.resolve(r));
  }

  listSkills(): string {
    const lines: string[] = [];
    for (const root of this.skillRoots()) {
      if (!fs.existsSync(root)) continue;
      const walk = (dir: string, depth: number) => {
        if (depth > 6 || lines.length > 500) return;
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(full, depth + 1);
          else if (ent.name === "SKILL.md") lines.push(full);
        }
      };
      try {
        walk(root, 0);
      } catch {
        // unreadable skill dir: skip
      }
    }
    const out = lines.sort().join("\n");
    this.tracker.log({
      type: "code_analysis",
      path: "skills",
      details: { toolName: "list_skills" },
      status: "executed",
    });
    return this.clip(out || "(none)");
  }

  readSkill(skillPath: string): string {
    const abs = path.isAbsolute(skillPath)
      ? path.normalize(skillPath)
      : path.resolve(this.config.codebasePath, skillPath);

    let real: string;
    try {
      real = fs.realpathSync(abs);
    } catch {
      throw new Error(`read_skill: not found: ${skillPath}`);
    }
    const allowed = this.skillRoots().some((root) => {
      let r = root;
      try {
        r = fs.realpathSync(root);
      } catch {
        // root missing
      }
      return real === r || real.startsWith(r + path.sep);
    });
    if (!allowed) throw new Error("read_skill: path is outside the configured skill directories");
    if (path.basename(real) !== "SKILL.md") throw new Error("read_skill: only SKILL.md files can be read");
    if (fs.statSync(real).size > this.config.maxFileSizeToRead) throw new Error("read_skill: file too large");

    const text = fs.readFileSync(real, "utf8");
    this.tracker.log({
      type: "code_analysis",
      path: real,
      details: { toolName: "read_skill" },
      status: "executed",
    });
    return this.clip(text);
  }

  /**
   * Apply every approved action. Folder and file operations are applied as a
   * unit: if any of them fails, all file/folder changes are rolled back and
   * shell commands are skipped. Shell commands run afterwards, in order.
   */
  applyApprovedFromTracker(): ApplyResult {
    const errors: string[] = [];
    const all = [...this.tracker.getAction()];
    const shell: ShellResult[] = [];

    const folders = all.filter((x) => x.type === "folder_create" && x.status === "approved");
    const fileOps = all
      .filter(
        (a) =>
          (a.type === "file_create" || a.type === "file_modify" || a.type === "file_delete") &&
          a.status === "approved",
      )
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    const shells = all.filter((x) => x.type === "shell_command" && x.status === "approved");

    const lastByPath = new Map<string, ActionLog>();
    for (const a of fileOps) lastByPath.set(a.path, a);

    const backups: Backup[] = [];
    const createdDirs: string[] = [];
    let failure: string | undefined;

    try {
      for (const a of folders) {
        const abs = this.resolveSafe(a.path);
        const first = fs.mkdirSync(abs, { recursive: true });
        if (first) createdDirs.push(first);
      }
      for (const [p, a] of lastByPath) {
        const target = this.resolveSafe(p);
        const existed = fs.existsSync(target);
        if (existed && fs.statSync(target).isDirectory()) {
          throw new Error(`${p}: target is a directory`);
        }
        backups.push({ abs: target, existed, content: existed ? fs.readFileSync(target) : undefined });
        if (a.type === "file_delete") {
          fs.rmSync(target, { force: true });
        } else {
          const first = fs.mkdirSync(path.dirname(target), { recursive: true });
          if (first) createdDirs.push(first);
          fs.writeFileSync(target, a.details.after ?? "", "utf8");
        }
      }
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    }

    if (failure) {
      errors.push(`Apply failed, all file changes were rolled back: ${failure}`);
      for (const b of backups.reverse()) {
        try {
          if (b.existed && b.content) fs.writeFileSync(b.abs, b.content);
          else if (!b.existed) fs.rmSync(b.abs, { force: true });
        } catch (e) {
          errors.push(`Rollback problem for ${relativePosix(this.root, b.abs)}: ${String(e)}`);
        }
      }
      for (const d of createdDirs.reverse()) {
        try {
          fs.rmSync(d, { recursive: true, force: true });
        } catch {
          // best effort
        }
      }
      for (const a of [...folders, ...fileOps]) this.tracker.updateStatus(a.id, "failed", true, `rolled back: ${failure}`);
      for (const a of shells) this.tracker.updateStatus(a.id, "failed", true, "skipped because file changes failed");
      return { errors, applied: 0, rolledBack: true, shell };
    }

    let applied = 0;
    for (const a of [...folders, ...fileOps]) {
      this.tracker.updateStatus(a.id, "applied", true);
      applied++;
    }

    for (const a of shells) {
      const cmd = a.details.command;
      if (!cmd) continue;
      if (!this.config.tools.allowShellExecution) {
        this.tracker.updateStatus(a.id, "failed", true, "shell execution disabled");
        errors.push(`Skipped (shell disabled): ${cmd}`);
        continue;
      }
      const r = spawnSync(cmd, {
        shell: true,
        cwd: this.config.codebasePath,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: SHELL_TIMEOUT_MS,
        windowsHide: true,
      });
      const output = clipOutput(`${r.stdout ?? ""}${r.stderr ?? ""}`.trim(), 4000);
      const ok = !r.error && r.status === 0;
      shell.push({ command: cmd, exitCode: r.status, ok, output });
      if (ok) {
        this.tracker.updateStatus(a.id, "applied", true);
        applied++;
      } else {
        const why = r.error
          ? r.error.message
          : r.signal
            ? `killed by ${r.signal}`
            : `exit code ${r.status}`;
        this.tracker.updateStatus(a.id, "failed", true, why);
        errors.push(`Shell command failed (${why}): ${cmd}`);
      }
    }

    return { errors, applied, rolledBack: false, shell };
  }

  /** Created or edited files as they would be after approval (for the self-check). */
  stagedFiles(): Array<{ path: string; content: string }> {
    return [...this.overlay.entries()].filter(([p]) => !this.deleted.has(p)).map(([p, content]) => ({ path: p, content }));
  }

  /** Whether a project path exists once the staged changes are applied (file or folder). */
  pathExists(rel: string): boolean {
    try {
      const key = this.norm(rel);
      if (this.deleted.has(key)) return false;
      if (this.overlay.has(key)) return true;
      return fs.existsSync(this.resolveSafe(rel));
    } catch {
      return false;
    }
  }

  clearStaging(): void {
    this.overlay.clear();
    this.deleted.clear();
  }
}
