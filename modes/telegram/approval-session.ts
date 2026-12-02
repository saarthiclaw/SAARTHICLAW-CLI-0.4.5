import { Markup } from "telegraf";
import type { ActionTracker } from "../agent/ActionTracker";
import type { ToolExecutor } from "../agent/tool-executor";
import type { ActionLog } from "../agent/types";
import { groupPending } from "../agent/approval";
import { clip, type Replier } from "./text";

export interface ApprovalSession {
  tracker: ActionTracker;
  executor: ToolExecutor;
  pending: ActionLog[];
  root: string;
}

export const approvalSessions = new Map<number, ApprovalSession>();

export function hasHighRisk(s: ApprovalSession): boolean {
  return groupPending(s.pending, s.root).some((g) => g.risk === "high");
}

export function approvalSummary(pending: ActionLog[], root: string): string {
  const groups = groupPending(pending, root);
  const lines = groups.map((g) => {
    const icon = g.kind === "shell" ? "🖥️" : g.kind === "folder" ? "📁" : g.isDelete ? "🗑️" : "📄";
    return `${icon} ${g.label} — ${g.risk.toUpperCase()}`;
  });
  return ["Staged changes — review before applying", "", ...lines, "", `Total: ${groups.length}`].join("\n");
}

export function approvalDiff(pending: ActionLog[], root: string): string {
  const parts: string[] = [];
  for (const g of groupPending(pending, root)) {
    if (g.kind === "shell") parts.push(`🖥️ Shell (HIGH risk): ${g.command}\n${g.reasons.slice(1).map((r) => `⚠ ${r}`).join("\n")}`.trim());
    else if (g.kind === "folder") parts.push(`📁 Create folder ${g.path}`);
    else parts.push(clip(`${g.isDelete ? "⚠ DELETE\n" : ""}${g.patch ?? ""}`, 1500));
  }
  return parts.join("\n\n").trim();
}

async function promptApproval(ctx: Replier, chatId: number, session: ApprovalSession): Promise<void> {
  approvalSessions.set(chatId, session);
  await ctx.reply(approvalSummary(session.pending, session.root), {
    ...Markup.inlineKeyboard([
      [Markup.button.callback("📄 Show Diff", "approval_diff")],
      [
        Markup.button.callback("✅ Accept All", "approval_accept"),
        Markup.button.callback("❌ Reject All", "approval_reject"),
      ],
    ]),
  });
}

export async function finishOrApprove(
  ctx: Replier,
  chatId: number,
  tracker: ActionTracker,
  executor: ToolExecutor,
  root: string,
  noChangesMsg: string,
): Promise<void> {
  const pending = tracker.PendingMutation();
  if (pending.length === 0) {
    executor.clearStaging();
    await ctx.reply(noChangesMsg);
    return;
  }
  await promptApproval(ctx, chatId, { tracker, executor, pending, root });
}
