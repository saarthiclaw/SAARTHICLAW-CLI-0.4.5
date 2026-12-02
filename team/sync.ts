import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import chalk from "chalk";
import type { Session } from "../modes/session";
import { colorizePatch } from "../modes/agent/diff-view";
import { riskBadge } from "../modes/agent/approval";
import { createAuditLogger } from "../modes/agent/audit";
import type { ActionLog } from "../modes/agent/types";
import { isSecretPath, relativePosix, resolveInsideRoot } from "../modes/agent/path-safety";
import { clipOutput } from "../modes/agent/tool-executor";
import { runCancellable, RunCancelledError } from "../tui/signals";
import { NonInteractiveError } from "../tui/prompter";
import { UserFacingError } from "../cli/errors";
import { getTeamContext } from "./context";
import type { RemoteAction, TeamClient } from "./client";
import { readSyncState, sha256Hex, writeSyncState } from "./store";

const SHELL_TIMEOUT_MS = 5 * 60 * 1000;

export interface SyncOptions {
  /** Apply approved changes without asking. */
  yes?: boolean;
  /** Keep waiting (polling) while changes are still waiting for the Admin. */
  wait?: boolean;
  /** Run approved shell commands without asking again. */
  allowShell?: boolean;
  pollMs?: number;
  maxWaitMs?: number;
}

export interface ApplyOutcome {
  ok: boolean;
  /** true when the change was not attempted (e.g. a shell command the user chose not to run now). */
  skipped?: boolean;
  message: string;
}

export interface SyncSummary {
  applied: number;
  failed: number;
  rejected: number;
  pending: number;
  skipped: number;
}

function label(a: RemoteAction): string {
  if (a.type === "shell_command") return `Shell: ${a.command ?? ""}`;
  const verb: Record<string, string> = { file_create: "create", file_modify: "modify", file_delete: "delete", folder_create: "folder" };
  return `${a.path} (${verb[a.type] ?? a.type})`;
}

function currentHash(abs: string): string | null {
  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) return "directory";
    return sha256Hex(fs.readFileSync(abs));
  } catch {
    return null;
  }
}

const CONFLICT = "changed on this computer after the change was proposed, so it was NOT applied. Ask the agent again with the latest code.";

/**
 * Apply one approved change from the dashboard. File changes are only written
 * when the file is still exactly what the agent saw (same hash), so an
 * approval can never overwrite newer work.
 */
export function applyRemoteAction(root: string, a: RemoteAction, opts: { runShell: boolean }): ApplyOutcome {
  if (a.type === "shell_command") {
    const cmd = a.command ?? "";
    if (!cmd) return { ok: false, message: "No command received." };
    if (!opts.runShell) return { ok: false, skipped: true, message: "Not run yet." };
    const r = spawnSync(cmd, { shell: true, cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: SHELL_TIMEOUT_MS, windowsHide: true });
    const out = clipOutput(`${r.stdout ?? ""}${r.stderr ?? ""}`.trim(), 400);
    if (!r.error && r.status === 0) return { ok: true, message: out ? `Ran OK: ${out}` : "Ran OK" };
    const why = r.error ? r.error.message : r.signal ? `killed by ${r.signal}` : `exit code ${r.status}`;
    return { ok: false, message: `Command failed (${why})${out ? `: ${out}` : ""}` };
  }

  let abs: string;
  try {
    abs = resolveInsideRoot(root, a.path ?? "");
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
  const rel = relativePosix(root, abs);
  if (rel === "." || isSecretPath(rel)) return { ok: false, message: `Refused: ${rel} is protected.` };

  if (a.type === "folder_create") {
    if (currentHash(abs) !== null && currentHash(abs) !== "directory") return { ok: false, message: `${rel} exists and is a file.` };
    fs.mkdirSync(abs, { recursive: true });
    return { ok: true, message: "Folder created" };
  }

  const now = currentHash(abs);
  if (now === "directory") return { ok: false, message: `${rel} is a folder, not a file.` };

  if (a.type === "file_delete") {
    if (now === null) return { ok: true, message: "Already deleted" };
    if (now !== a.baseHash) return { ok: false, message: `${rel} ${CONFLICT}` };
    fs.rmSync(abs, { force: true });
    return { ok: true, message: "Deleted" };
  }

  if (typeof a.after !== "string") return { ok: false, message: "The approved content was not received." };
  if (now !== null && now === sha256Hex(a.after)) return { ok: true, message: "Already up to date" };
  if (now !== (a.baseHash ?? null)) return { ok: false, message: `${rel} ${CONFLICT}` };
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, a.after, "utf8");
  return { ok: true, message: a.type === "file_create" ? "Created" : "Updated" };
}

function auditEvent(root: string, a: RemoteAction, outcome: ApplyOutcome): void {
  const log = createAuditLogger(root);
  const action: ActionLog = {
    id: `team_${a.id}`,
    timestamp: new Date(),
    type: a.type,
    path: a.path ?? "shell",
    details: { command: a.command ?? undefined },
    status: outcome.ok ? "applied" : "failed",
  };
  log({ kind: outcome.ok ? "applied" : "failed", action, mode: "team-sync", reason: outcome.ok ? undefined : outcome.message });
}

const ORDER: Record<string, number> = { folder_create: 0, file_create: 1, file_modify: 1, file_delete: 2, shell_command: 3 };

async function applyApproved(session: Session, client: TeamClient, approved: RemoteAction[], opts: SyncOptions, summary: SyncSummary): Promise<void> {
  console.log(chalk.bold(`\n✅ Approved by the Admin (${approved.length})\n`));
  for (const a of approved) {
    console.log(`${chalk.bold(label(a))}  ${riskBadge(a.risk)}  ${chalk.dim(a.decidedBy ? `approved by ${a.decidedBy}` : "")}`);
    if (a.type === "shell_command") console.log("  " + chalk.inverse(` ${a.command ?? ""} `));
    else if (a.diff) console.log(colorizePatch(a.diff, 80));
    console.log("");
  }

  if (!opts.yes) {
    if (!session.prompter.interactive) throw new NonInteractiveError("`saarthiclaw team sync` without --yes");
    const go = await session.prompter.confirm({
      message: `Apply ${approved.length === 1 ? "this approved change" : `these ${approved.length} approved changes`} to your files now?`,
      initialValue: true,
    });
    if (!go) {
      summary.skipped += approved.length;
      console.log(chalk.yellow("Not applied. They stay approved — run `saarthiclaw team sync` again when you are ready.\n"));
      return;
    }
  }

  const sorted = [...approved].sort((x, y) => (ORDER[x.type] ?? 9) - (ORDER[y.type] ?? 9) || x.id - y.id);
  for (const a of sorted) {
    let runShell = Boolean(opts.allowShell || session.config.allowShellExecution);
    if (a.type === "shell_command" && !runShell && session.prompter.interactive && !opts.yes) {
      runShell = await session.prompter.confirm({ message: `Run the approved command now?  ${a.command}`, initialValue: false });
    }
    const outcome = applyRemoteAction(session.root, a, { runShell });
    if (outcome.skipped) {
      summary.skipped++;
      console.log(`  ${chalk.dim("… later ")} ${label(a)} ${chalk.dim("— still approved; run `team sync --allow-shell` to run it")}`);
      continue;
    }
    auditEvent(session.root, a, outcome);
    try {
      await client.reportResult(a.id, outcome.ok, outcome.message);
    } catch (e) {
      console.log(chalk.yellow(`  ⚠ Could not report the result of #${a.id} to the dashboard: ${(e as Error).message}`));
    }
    if (outcome.ok) {
      summary.applied++;
      console.log(`  ${chalk.green("✓")} ${label(a)} ${chalk.dim(`— ${outcome.message}`)}`);
    } else {
      summary.failed++;
      console.log(`  ${chalk.red("✗")} ${label(a)} ${chalk.red(`— ${outcome.message}`)}`);
    }
  }
  console.log("");
}

/**
 * `saarthiclaw team sync`: show the Admin's decisions on this developer's
 * proposals and apply the approved ones on this computer.
 */
export async function runTeamSync(session: Session, opts: SyncOptions = {}): Promise<SyncSummary> {
  const summary: SyncSummary = { applied: 0, failed: 0, rejected: 0, pending: 0, skipped: 0 };
  const team = await getTeamContext(session, { refresh: true });
  if (team.mode === "solo" || !team.client) {
    throw new UserFacingError("This project is not connected to a team dashboard.", "Run `saarthiclaw team connect <dashboard-url>` first.");
  }
  if (team.mode === "admin") {
    const me = team.me;
    console.log(chalk.bold("\n🔄 Team sync\n"));
    console.log("As the Admin you approve your own changes in the terminal, so there is nothing to apply here.");
    if (me?.pendingApprovals) console.log(chalk.yellow(`• ${me.pendingApprovals} change${me.pendingApprovals === 1 ? "" : "s"} from your team are waiting for you on the dashboard → Approvals.`));
    if (me?.inbox) console.log(chalk.cyan(`• ${me.inbox} forwarded suggestion${me.inbox === 1 ? "" : "s"} ready for the agent → run \`saarthiclaw team inbox\`.`));
    console.log("");
    return summary;
  }

  const client = team.client;
  const state = readSyncState(session.root);
  const seen = new Set(state.seen);
  const pollMs = opts.pollMs ?? session.teamPollMs ?? 3000;
  const deadline = Date.now() + (opts.maxWaitMs ?? 30 * 60 * 1000);
  let waitingShown = false;

  console.log(chalk.bold("\n🔄 Team sync") + chalk.dim(`  ${team.me?.name ?? ""} · ${team.link?.server ?? ""}\n`));

  try {
    while (true) {
      const actions = await client.myActions();

      for (const a of actions) {
        if (seen.has(a.id)) continue;
        if (a.status === "rejected") {
          seen.add(a.id);
          summary.rejected++;
          console.log(`${chalk.yellow("✗ Rejected")} ${label(a)}${a.decidedBy ? chalk.dim(` by ${a.decidedBy}`) : ""}${a.rejectReason ? ` — ${chalk.italic(a.rejectReason)}` : ""}`);
        } else if (a.status === "executed" || a.status === "failed") {
          seen.add(a.id);
        }
      }

      const approved = actions.filter((a) => a.status === "approved");
      if (approved.length) await applyApproved(session, client, approved, opts, summary);

      const pending = actions.filter((a) => a.status === "pending");
      summary.pending = pending.length;
      state.seen = [...seen];
      state.lastSyncAt = new Date().toISOString();
      writeSyncState(session.root, state);

      if (!opts.wait || pending.length === 0 || summary.skipped > 0) break;
      if (Date.now() > deadline) {
        console.log(chalk.yellow("Stopped waiting after 30 minutes."));
        break;
      }
      if (!waitingShown) {
        waitingShown = true;
        console.log(chalk.cyan(`⏳ Waiting for the Admin to review ${pending.length} change${pending.length === 1 ? "" : "s"}… `) + chalk.dim("(Ctrl+C stops waiting; nothing is lost)"));
      }
      await runCancellable((signal) => sleep(pollMs, undefined, { signal }));
    }
  } catch (e) {
    if (!(e instanceof RunCancelledError)) throw e;
    console.log(chalk.yellow("\nStopped waiting. Your changes are still with the Admin — run `saarthiclaw team sync` later."));
  }

  const parts = [];
  if (summary.applied) parts.push(chalk.green(`${summary.applied} applied`));
  if (summary.failed) parts.push(chalk.red(`${summary.failed} failed`));
  if (summary.rejected) parts.push(chalk.yellow(`${summary.rejected} rejected`));
  if (summary.skipped) parts.push(chalk.dim(`${summary.skipped} left for later`));
  if (summary.pending) parts.push(chalk.cyan(`${summary.pending} still waiting for the Admin`));
  console.log(parts.length ? `\n${parts.join(" · ")}\n` : chalk.dim("\nAll caught up — nothing new from the Admin.\n"));
  return summary;
}
