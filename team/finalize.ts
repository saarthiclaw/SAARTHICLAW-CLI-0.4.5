import chalk from "chalk";
import type { Session } from "../modes/session";
import type { ActionTracker } from "../modes/agent/ActionTracker";
import type { ToolExecutor, ApplyResult } from "../modes/agent/tool-executor";
import { runApprovalFlow, showGroup, stagedSummaryTable } from "../modes/agent/approval";
import { reportApply } from "../modes/agent/run";
import { getTeamContext, type TeamContext } from "./context";
import { buildStagedItems, describeItems, newBatchId, type StagedItem } from "./payload";
import type { OutgoingItem } from "./client";

export interface FinalizeInfo {
  /** What the user asked for (shown to the Admin as the reason). */
  task: string;
  /** The agent's own summary of what it did. */
  summary?: string;
  /** Needs-approval members: send everything to the Admin without asking (`agent --send`). */
  autoSend?: boolean;
}

export interface FinalizeOutcome {
  approved: boolean;
  result?: ApplyResult;
  /** Number of changes sent to the Admin for approval (needs-approval members). */
  sent?: number;
}

function clip(s: string | undefined, n: number): string {
  const t = (s ?? "").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function wire(s: StagedItem, extra: Partial<OutgoingItem> = {}): OutgoingItem {
  return { ...s.item, ...extra };
}

/** Local review + apply, then (Admin / Trusted) log what was applied on the dashboard. */
async function applyLocally(session: Session, tracker: ActionTracker, executor: ToolExecutor, info: FinalizeInfo, team: TeamContext): Promise<FinalizeOutcome> {
  const staged = team.client ? buildStagedItems(tracker.PendingMutation(), session.root) : [];
  const ok = await runApprovalFlow(tracker, session.prompter, { root: session.root });
  if (!ok) return { approved: false };
  const result = executor.applyApprovedFromTracker();
  reportApply(result);

  if (team.client && !team.offline && staged.length) {
    const byId = new Map(tracker.getActions().map((a) => [a.id, a]));
    const decided = staged
      .map((s) => ({ s, statuses: s.actionIds.map((id) => byId.get(id)?.status) }))
      .filter(({ statuses }) => statuses.some((st) => st === "applied" || st === "failed"));
    if (decided.length) {
      const items = decided.map(({ s, statuses }) => {
        const good = statuses.every((st) => st === "applied");
        const why = s.actionIds.map((id) => byId.get(id)?.details.error).find(Boolean);
        return wire(s, { after: undefined, ok: good, message: good ? "Applied" : clip(why ?? "Failed", 300) });
      });
      try {
        await team.client.recordApplied({ task: clip(info.task, 1000), summary: clip(info.summary, 1500), batchId: newBatchId(), items });
        console.log(chalk.dim(`📋 Logged ${items.length} change${items.length === 1 ? "" : "s"} on the team dashboard.\n`));
      } catch (e) {
        console.log(chalk.yellow(`⚠ Applied locally, but could not log on the team dashboard: ${(e as Error).message}\n`));
      }
    }
  }
  return { approved: true, result };
}

/** Needs-approval members: show the changes, then send the chosen ones to the Admin. Nothing is written. */
async function sendForApproval(session: Session, tracker: ActionTracker, info: FinalizeInfo, team: TeamContext): Promise<FinalizeOutcome> {
  const pending = tracker.PendingMutation();
  const staged = buildStagedItems(pending, session.root);
  if (staged.length === 0) {
    tracker.discardPending("nothing to send");
    console.log(chalk.dim("\nNothing to send.\n"));
    return { approved: false };
  }

  console.log(chalk.bold(`\n📝 Staged changes (${staged.length}) — nothing has been written`));
  console.log(chalk.dim(`   Your level is Needs approval: these go to the Admin, who approves or rejects each one.\n`));
  console.log(stagedSummaryTable(pending, session.root));
  for (const s of staged) showGroup(s.group);
  console.log("");

  const how = info.autoSend ? "all" : await session.prompter.select({
    message: `Send ${staged.length === 1 ? "this change" : `these ${staged.length} changes`} to the Admin for approval?`,
    options: [
      { value: "all", label: "Send all for approval" },
      ...(staged.length > 1 ? [{ value: "pick" as const, label: "Choose which to send" }] : []),
      { value: "none", label: "Discard (send nothing)" },
    ],
    initialValue: "all",
  });

  let chosen = staged;
  if (how === "none") chosen = [];
  if (how === "pick") {
    const ids = await session.prompter.multiselect({
      message: "Which changes should go to the Admin?",
      options: staged.map((s, i) => ({ value: String(i), label: s.group.label })),
      initialValues: staged.map((_, i) => String(i)),
      required: false,
    });
    chosen = staged.filter((_, i) => ids.includes(String(i)));
  }

  if (chosen.length === 0) {
    tracker.discardPending("not sent");
    console.log(chalk.yellow("\nNothing was sent and nothing was written.\n"));
    return { approved: false, sent: 0 };
  }

  const res = await team.client!.propose({
    task: clip(info.task, 1000),
    summary: clip(info.summary, 1500),
    batchId: newBatchId(),
    items: chosen.map((s) => wire(s)),
  });
  for (const s of chosen) for (const id of s.actionIds) tracker.updateStatus(id, "submitted", false);
  tracker.discardPending("not sent");

  console.log(chalk.green(`\n📨 Sent ${res.ids.length} change${res.ids.length === 1 ? "" : "s"} to the Admin for approval.`) + chalk.dim(" Nothing was written yet.\n"));

  // One command for the whole flow: wait here, apply as soon as the Admin approves.
  const wait = session.prompter.interactive
    ? await session.prompter.confirm({ message: "Wait here for the Admin's decision? (approved changes are applied here right after)", initialValue: true })
    : false;
  if (wait) {
    const { runTeamSync } = await import("./sync");
    const summary = await runTeamSync(session, { wait: true });
    return { approved: summary.applied > 0, sent: res.ids.length };
  }
  console.log(chalk.dim("   When the Admin approves on the dashboard, run ") + chalk.bold("saarthiclaw team sync") + chalk.dim(" to apply them here"));
  console.log(chalk.dim("   (or ") + chalk.bold("saarthiclaw team sync --wait") + chalk.dim(" to wait for the decision).\n"));
  return { approved: false, sent: res.ids.length };
}

/** Suggest-only members cannot change code; offer to send the idea to the Admin instead. */
async function offerSuggestion(session: Session, tracker: ActionTracker, info: FinalizeInfo, team: TeamContext): Promise<FinalizeOutcome> {
  const staged = buildStagedItems(tracker.PendingMutation(), session.root);
  tracker.discardPending("suggest-only level");
  console.log(chalk.yellow("\nYour level is Suggest only, so code changes can't be applied or sent for approval. Nothing was written."));
  const send = await session.prompter.confirm({ message: "Send this as a suggestion to the Admin instead?", initialValue: true });
  if (!send) return { approved: false };
  const touched = staged.length ? ` (the agent wanted to ${clip(describeItems(staged), 200)})` : "";
  const message = clip(`${info.task}${touched}`, 500).padEnd(10, ".");
  await team.client!.suggest(message);
  console.log(chalk.green("\n💡 Suggestion sent. The Admin sees it on the dashboard under Suggestions.\n"));
  return { approved: false };
}

/**
 * The single last step of every mode that stages changes (Agent, Plan, Ask --save):
 *  - solo, Admin, Trusted → review in this terminal and apply (team: also logged on the dashboard)
 *  - Needs approval      → send to the Admin; applied later by `saarthiclaw team sync`
 *  - Suggest only        → nothing applied; offer to send a suggestion
 */
export async function finalizeStaged(session: Session, tracker: ActionTracker, executor: ToolExecutor, info: FinalizeInfo): Promise<FinalizeOutcome> {
  if (tracker.PendingMutation().length === 0) {
    console.log(chalk.dim("\nNothing to approve — no file changes were staged.\n"));
    return { approved: false };
  }
  const team = await getTeamContext(session);
  switch (team.mode) {
    case "solo":
    case "admin":
    case "trusted":
      return applyLocally(session, tracker, executor, info, team);
    case "needs_approval":
      return sendForApproval(session, tracker, info, team);
    case "suggest_only":
      return offerSuggestion(session, tracker, info, team);
  }
}
