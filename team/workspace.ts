import fs from "node:fs";
import path from "node:path";
import { projectStateDir } from "../config/workspace";
import { isSecretPath } from "../modes/agent/path-safety";
import { sha256Hex } from "./store";
import { TeamApiError, type TeamClient, type WorkspacePushChange } from "./client";

/**
 * Keeps a laptop project folder and the dashboard's web copy of the project in step
 * (`saarthiclaw team watch`).
 *
 *  ⬇ Website → laptop: every new version on the dashboard (web edits, approved requests, AI changes,
 *    reverts) is written into the folder — but only for files you have not edited locally since the
 *    last sync. Otherwise it is reported as a conflict and your file is left alone.
 *  ⬆ Laptop → website (Admin / Trusted only): files you edit, add or delete in the folder are sent to
 *    the dashboard as one version, with the hash of the version they were based on, so a newer website
 *    change is never overwritten.
 *
 * Only text files are synced. node_modules, build folders, dot-folders, secrets (.env, keys) and files
 * over 1 MB are skipped.
 */

export interface WorkspaceSyncState {
  /** Last dashboard version this folder has seen. 0 = never synced. */
  lastVersionId: number;
  /** path -> sha256 of the file as it was at the last sync (what both sides agreed on). */
  files: Record<string, string>;
  /** path -> server hash for files where both sides changed (left untouched until resolved). */
  conflicts: Record<string, string>;
}

export type Prefer = "website" | "laptop";

export interface SyncReport {
  pulled: string[];
  pushed: string[];
  deletedLocal: string[];
  conflicts: string[];
  /** Set on the first sync when both sides have different content and no preference was given. */
  needsChoice?: { differing: string[]; onlyLaptop: string[]; onlyWebsite: string[] };
  versionNote?: string;
  skippedDeletes?: number;
}

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage", "__pycache__", "venv", ".venv", "vendor"]);
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tar|rar|7z|woff2?|ttf|otf|eot|mp3|mp4|wav|mov|avi|exe|dll|so|dylib|class|jar|db|sqlite|lockb)$/i;
const MAX_FILE = 1024 * 1024;
const MAX_FILES = 2000;

export function workspaceStateFile(root: string): string {
  return path.join(projectStateDir(root), "workspace-sync.json");
}

export function readWorkspaceState(root: string): WorkspaceSyncState {
  try {
    const raw = JSON.parse(fs.readFileSync(workspaceStateFile(root), "utf8")) as Partial<WorkspaceSyncState>;
    return {
      lastVersionId: Number.isInteger(raw.lastVersionId) ? Number(raw.lastVersionId) : 0,
      files: raw.files && typeof raw.files === "object" ? raw.files : {},
      conflicts: raw.conflicts && typeof raw.conflicts === "object" ? raw.conflicts : {},
    };
  } catch {
    return { lastVersionId: 0, files: {}, conflicts: {} };
  }
}

export function writeWorkspaceState(root: string, state: WorkspaceSyncState): void {
  const file = workspaceStateFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}

export function resetWorkspaceState(root: string): void {
  try { fs.unlinkSync(workspaceStateFile(root)); } catch { /* not there */ }
}

/** Synced files in the folder: path -> text. */
export function scanLocal(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, rel: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (out.size >= MAX_FILES) return;
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (ent.name.startsWith(".") || SKIP_DIRS.has(ent.name)) continue;
        walk(path.join(dir, ent.name), relPath);
      } else if (ent.isFile()) {
        if (!isSyncable(relPath)) continue;
        const full = path.join(dir, ent.name);
        try {
          if (fs.statSync(full).size > MAX_FILE) continue;
          const text = fs.readFileSync(full, "utf8");
          if (text.includes("\u0000")) continue;
          out.set(relPath, text);
        } catch { /* unreadable: skip */ }
      }
    }
  };
  walk(root, "");
  return out;
}

export function isSyncable(relPosix: string): boolean {
  if (!relPosix || relPosix.split("/").some((p) => p === ".." || p.startsWith(".") || SKIP_DIRS.has(p))) return false;
  if (isSecretPath(relPosix) || BINARY_EXT.test(relPosix)) return false;
  return true;
}

function resolveInside(root: string, rel: string): string {
  const full = path.resolve(root, ...rel.split("/"));
  const r = path.resolve(root);
  if (full !== r && !full.startsWith(r + path.sep)) throw new Error(`Refusing a path outside the project: ${rel}`);
  return full;
}

function writeLocal(root: string, rel: string, content: string | null): void {
  if (!isSyncable(rel)) return;
  const full = resolveInside(root, rel);
  if (content === null) {
    try { fs.unlinkSync(full); } catch { /* already gone */ }
    // remove empty folders left behind
    let dir = path.dirname(full);
    while (dir !== path.resolve(root) && dir.startsWith(path.resolve(root))) {
      try { if (fs.readdirSync(dir).length) break; fs.rmdirSync(dir); } catch { break; }
      dir = path.dirname(dir);
    }
    return;
  }
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = `${full}.saarthiclaw-tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, full);
}

const hashOf = (text: string | undefined | null) => (text === undefined || text === null ? null : sha256Hex(text));

export interface SyncOptions {
  canPush: boolean;
  /** How to settle files that differ on both sides (first sync and conflicts). Omit to only report them. */
  prefer?: Prefer;
  /** Refuse to push more than this many deletions at once (protects against a moved or emptied folder). */
  maxDeletes?: number;
}

/** One sync round: pull website changes, then (Admin/Trusted) push laptop edits. */
export async function syncWorkspace(root: string, client: TeamClient, opts: SyncOptions): Promise<SyncReport> {
  const state = readWorkspaceState(root);
  const report: SyncReport = { pulled: [], pushed: [], deletedLocal: [], conflicts: [] };
  const local = scanLocal(root);

  if (state.lastVersionId === 0 && Object.keys(state.files).length === 0) {
    const first = await firstSync(root, client, state, local, opts, report);
    writeWorkspaceState(root, state);
    if (!first) return report;
    return report;
  }

  // ⬇ pull
  const changes = await client.workspace(state.lastVersionId);
  if (changes.snapshot) {
    // The dashboard sent a full copy (history was reset or we are far behind): reconcile file by file.
    const server = new Map(changes.snapshot.map((f) => [f.path, f.content]));
    const paths = new Set([...server.keys(), ...Object.keys(state.files)]);
    for (const p of paths) applyServerFile(root, state, local, p, server.has(p) ? server.get(p)! : null, opts, report);
  } else {
    for (const v of changes.versions ?? []) for (const f of v.files) applyServerFile(root, state, local, f.path, f.after, opts, report);
  }
  state.lastVersionId = changes.latestVersionId;
  writeWorkspaceState(root, state);

  // ⬆ push
  if (opts.canPush) await pushLocal(root, client, state, scanLocal(root), opts, report);
  writeWorkspaceState(root, state);
  return report;
}

function applyServerFile(root: string, state: WorkspaceSyncState, local: Map<string, string>, p: string, after: string | null, opts: SyncOptions, report: SyncReport): void {
  if (!isSyncable(p)) return;
  const localText = local.has(p) ? local.get(p)! : null;
  const localHash = hashOf(localText), afterHash = hashOf(after), recorded = state.files[p] ?? null;
  if (localHash === afterHash) { // already the same
    if (afterHash) state.files[p] = afterHash; else delete state.files[p];
    delete state.conflicts[p];
    return;
  }
  const untouched = localHash === recorded;
  if (untouched || opts.prefer === "website") {
    writeLocal(root, p, after);
    if (after === null) { delete state.files[p]; local.delete(p); report.deletedLocal.push(p); }
    else { state.files[p] = afterHash!; local.set(p, after); report.pulled.push(p); }
    delete state.conflicts[p];
    return;
  }
  // Both sides changed this file.
  if (opts.prefer === "laptop" && opts.canPush) { state.conflicts[p] = afterHash ?? "deleted"; return; } // pushLocal sends ours on top
  state.conflicts[p] = afterHash ?? "deleted";
  report.conflicts.push(p);
}

async function pushLocal(root: string, client: TeamClient, state: WorkspaceSyncState, local: Map<string, string>, opts: SyncOptions, report: SyncReport): Promise<void> {
  const changes: WorkspacePushChange[] = [];
  const paths = new Set([...local.keys(), ...Object.keys(state.files)]);
  for (const p of paths) {
    const text = local.has(p) ? local.get(p)! : null;
    const h = hashOf(text), recorded = state.files[p] ?? null;
    if (h === recorded) continue;
    if (state.conflicts[p] !== undefined) {
      if (opts.prefer !== "laptop") continue; // wait for the person to choose
      const serverHash = state.conflicts[p] === "deleted" ? null : state.conflicts[p];
      changes.push({ path: p, content: text, baseHash: serverHash });
      continue;
    }
    changes.push({ path: p, content: text, baseHash: recorded });
  }
  if (!changes.length) return;
  const deletes = changes.filter((c) => c.content === null).length;
  const max = opts.maxDeletes ?? 25;
  if (deletes > max && deletes > Object.keys(state.files).length / 2) {
    report.skippedDeletes = deletes;
    const keep = changes.filter((c) => c.content !== null);
    if (!keep.length) return;
    changes.length = 0; changes.push(...keep);
  }
  try {
    const res = await client.pushWorkspace(changes.slice(0, MAX_FILES));
    for (const c of changes) {
      if (c.content === null) delete state.files[c.path]; else state.files[c.path] = sha256Hex(c.content);
      delete state.conflicts[c.path];
      report.pushed.push(c.path);
    }
    if (res.version) report.versionNote = `version #${res.version.id}`;
  } catch (e) {
    if (e instanceof TeamApiError && e.code === "CONFLICT") {
      // The website changed meanwhile: the next pull brings it in, then we try again.
      for (const c of changes) if (!report.conflicts.includes(c.path)) report.conflicts.push(c.path);
      return;
    }
    throw e;
  }
}

/** First sync of this folder. Returns false when a choice is needed. */
async function firstSync(root: string, client: TeamClient, state: WorkspaceSyncState, local: Map<string, string>, opts: SyncOptions, report: SyncReport): Promise<boolean> {
  const snap = await client.workspace(0);
  const server = new Map((snap.snapshot ?? []).map((f) => [f.path, f.content]));
  const differing: string[] = [], onlyLaptop: string[] = [], onlyWebsite: string[] = [];
  for (const [p, c] of server) {
    if (!isSyncable(p)) continue;
    if (!local.has(p)) onlyWebsite.push(p);
    else if (local.get(p) !== c) differing.push(p);
  }
  for (const p of local.keys()) if (!server.has(p)) onlyLaptop.push(p);

  const websiteEmpty = server.size === 0;
  const needChoice = differing.length > 0 || (onlyLaptop.length > 0 && !websiteEmpty);
  if (needChoice && !opts.prefer) { report.needsChoice = { differing, onlyLaptop, onlyWebsite }; return false; }
  const laptopWins = opts.prefer === "laptop" || (websiteEmpty && opts.canPush);
  if (laptopWins && !opts.canPush) throw new Error("Only the Admin and Trusted members can send this folder to the website.");

  // Files that are the same on both sides are already in sync.
  for (const [p, c] of server) if (local.get(p) === c) state.files[p] = sha256Hex(c);

  if (laptopWins) {
    const changes: WorkspacePushChange[] = [];
    for (const p of [...differing, ...onlyLaptop]) changes.push({ path: p, content: local.get(p)!, baseHash: hashOf(server.get(p)) });
    // Website-only files are brought down (nothing is deleted on the first sync).
    for (const p of onlyWebsite) { writeLocal(root, p, server.get(p)!); state.files[p] = sha256Hex(server.get(p)!); report.pulled.push(p); }
    if (changes.length) {
      const res = await client.pushWorkspace(changes, "Synced from the laptop folder");
      for (const c of changes) { state.files[c.path] = sha256Hex(c.content!); report.pushed.push(c.path); }
      if (res.version) report.versionNote = `version #${res.version.id}`;
    }
  } else {
    // Website wins: bring every website file down. Laptop-only files stay on the laptop (not deleted).
    for (const p of [...differing, ...onlyWebsite]) { writeLocal(root, p, server.get(p)!); state.files[p] = sha256Hex(server.get(p)!); report.pulled.push(p); }
    if (opts.canPush && onlyLaptop.length) {
      const changes = onlyLaptop.map((p) => ({ path: p, content: local.get(p)!, baseHash: null }));
      const res = await client.pushWorkspace(changes, "Synced from the laptop folder");
      for (const c of changes) { state.files[c.path] = sha256Hex(c.content!); report.pushed.push(c.path); }
      if (res.version) report.versionNote = `version #${res.version.id}`;
    }
  }
  const after = await client.workspace(0);
  state.lastVersionId = after.latestVersionId;
  return true;
}
