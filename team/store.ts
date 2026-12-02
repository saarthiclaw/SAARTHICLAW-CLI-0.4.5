import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { userConfigDir } from "../config";
import { projectStateDir } from "../config/workspace";
import { UserFacingError } from "../cli/errors";

/**
 * Where team settings live:
 *  - `.saarthiclaw/team.json` in the project: which dashboard this project uses (no secrets).
 *  - `~/.saarthiclaw/credentials.json`: the access key per dashboard URL, outside the project
 *    so it can never be committed. `SAARTHICLAW_TEAM_KEY` overrides it (CI, demos).
 */
export interface TeamLink {
  server: string;
  name?: string;
  role?: "admin" | "member";
  permissionLevel?: string;
  projectName?: string;
  /** The dashboard provides AI for the team (Admin's key). Refreshed on every whoami. */
  teamAi?: boolean;
  connectedAt: string;
}

export interface SyncState {
  /** Server action ids whose outcome (rejected / applied / failed) was already shown. */
  seen: number[];
  lastSyncAt?: string;
}

export const KEY_PATTERN = /^sc_[am]_[a-f0-9]{8}_[a-f0-9]{32}$/;

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function teamFile(root: string): string {
  return path.join(projectStateDir(root), "team.json");
}

export function syncStateFile(root: string): string {
  return path.join(projectStateDir(root), "team-sync.json");
}

export function credentialsFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(userConfigDir(env), "credentials.json");
}

/** Validate and normalise a dashboard URL: http(s) only, no trailing slash, no path. */
export function normalizeServer(input: string): string {
  const raw = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) {
    throw new UserFacingError("The dashboard address must start with http:// or https://");
  }
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw new UserFacingError(`"${input}" is not a valid dashboard address.`, "Example: http://127.0.0.1:3000 or https://team.example.com");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UserFacingError("The dashboard address must start with http:// or https://");
  }
  return `${url.protocol}//${url.host}`;
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeJson(file: string, data: unknown, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode });
  if (mode !== undefined) {
    try {
      fs.chmodSync(file, mode);
    } catch {
      // chmod is a no-op on some Windows file systems
    }
  }
}

export function readTeamLink(root: string, env: NodeJS.ProcessEnv = process.env): TeamLink | undefined {
  const link = readJson<TeamLink>(teamFile(root));
  const override = env.SAARTHICLAW_TEAM_SERVER?.trim();
  if (override) return { ...(link ?? { connectedAt: new Date().toISOString() }), server: normalizeServer(override) };
  if (!link || typeof link.server !== "string" || !link.server) return undefined;
  return link;
}

export function writeTeamLink(root: string, link: TeamLink): void {
  writeJson(teamFile(root), link);
}

export function removeTeamLink(root: string): void {
  fs.rmSync(teamFile(root), { force: true });
  fs.rmSync(syncStateFile(root), { force: true });
}

type Credentials = Record<string, { key: string; savedAt: string }>;

/**
 * Keys are saved per dashboard AND per project folder, so two folders on one
 * computer can belong to different people (e.g. the Admin's copy and a
 * teammate's copy during a demo) without overwriting each other's key.
 */
export function credentialId(server: string, root: string): string {
  const abs = path.resolve(root);
  return `${server} ${process.platform === "win32" ? abs.toLowerCase() : abs}`;
}

export function readKey(server: string, root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.SAARTHICLAW_TEAM_KEY?.trim();
  if (fromEnv) return fromEnv;
  const creds = readJson<Credentials>(credentialsFile(env)) ?? {};
  // Strictly per folder: a copied project never inherits someone else's key.
  const k = creds[credentialId(server, root)]?.key;
  return typeof k === "string" && k ? k : undefined;
}

export function saveKey(server: string, root: string, key: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = credentialsFile(env);
  const creds = readJson<Credentials>(file) ?? {};
  creds[credentialId(server, root)] = { key, savedAt: new Date().toISOString() };
  writeJson(file, creds, 0o600);
  return file;
}

export function removeKey(server: string, root: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = credentialsFile(env);
  const creds = readJson<Credentials>(file);
  if (!creds) return;
  const id = credentialId(server, root);
  if (!(id in creds)) return;
  delete creds[id];
  writeJson(file, creds, 0o600);
}

export function readSyncState(root: string): SyncState {
  const s = readJson<SyncState>(syncStateFile(root));
  return { seen: Array.isArray(s?.seen) ? s!.seen.filter((n) => Number.isInteger(n)).slice(-2000) : [], lastSyncAt: s?.lastSyncAt };
}

export function writeSyncState(root: string, state: SyncState): void {
  writeJson(syncStateFile(root), { seen: state.seen.slice(-2000), lastSyncAt: state.lastSyncAt });
}

/**
 * Which AI this folder uses: the team's (through the dashboard) when the dashboard offers it and
 * this folder has its own access key; otherwise the local OpenRouter key.
 * SAARTHICLAW_OWN_AI_KEY=1 forces the local key.
 */
export function teamAiFor(root: string, env: NodeJS.ProcessEnv = process.env): { server: string; key: string } | undefined {
  if (env.SAARTHICLAW_OWN_AI_KEY === "1") return undefined;
  const link = readTeamLink(root, env);
  if (!link?.teamAi) return undefined;
  const key = readKey(link.server, root, env);
  return key ? { server: link.server, key } : undefined;
}
