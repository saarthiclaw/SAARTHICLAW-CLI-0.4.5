import chalk from "chalk";
import type { ActionTracker } from "./ActionTracker";
import type { ActionLog } from "./types";
import { colorizePatch, composeBeforeAfter, formatPatch } from "./diff-view";
import { classifyAction, maxRisk, type RiskLevel } from "./risk";
import type { Prompter } from "../../tui/prompter";
import { renderTable } from "../../tui/ui";

export interface ReviewGroup {
  label: string;
  kind: "folder" | "file" | "shell";
  path: string;
  actionIds: string[];
  types: string[];
  patch: string | null;
  risk: RiskLevel;
  reasons: string[];
  command?: string;
  isDelete: boolean;
}

const RISK_COLOR: Record<RiskLevel, (s: string) => string> = {
  low: chalk.green,
  medium: chalk.yellow,
  high: chalk.red.bold,
};

export function riskBadge(level: RiskLevel): string {
  return RISK_COLOR[level](level.toUpperCase());
}

const TYPE_LABEL: Record<string, string> = {
  file_create: "create",
  file_modify: "modify",
  file_delete: "delete",
  folder_create: "folder",
  shell_command: "shell",
};

/** Group pending actions by path (shell commands individually). */
export function groupPending(pending: ActionLog[], root: string = process.cwd()): ReviewGroup[] {
  const byPath = new Map<string, ActionLog[]>();
  const shells: ActionLog[] = [];

  for (const a of pending) {
    if (a.type === "shell_command") {
      shells.push(a);
      continue;
    }
    if (!byPath.has(a.path)) byPath.set(a.path, []);
    byPath.get(a.path)!.push(a);
  }

  const groups: ReviewGroup[] = [];
  const entries = [...byPath.entries()].sort(([a], [b]) => a.localeCompare(b));

  for (const [p, acts] of entries) {
    const sorted = [...acts].sort((x, y) => x.timestamp.getTime() - y.timestamp.getTime());
    const ids = sorted.map((x) => x.id);
    const assessments = sorted.map((x) => classifyAction(x, root));
    const risk = maxRisk(assessments.map((r) => r.level));
    const reasons = [...new Set(assessments.flatMap((r) => r.reasons))];
    const types = [...new Set(sorted.map((x) => x.type))];

    if (sorted.every((x) => x.type === "folder_create")) {
      groups.push({
        label: `Create folder ${p}`,
        kind: "folder",
        path: p,
        actionIds: ids,
        types,
        patch: null,
        risk,
        reasons,
        isDelete: false,
      });
      continue;
    }

    const fileActs = sorted.filter((x) => x.type !== "folder_create");
    const { before, after } = composeBeforeAfter(fileActs);
    const last = fileActs[fileActs.length - 1]!;
    const isDelete = last.type === "file_delete";
    const edits = fileActs.length > 1 ? `, ${fileActs.length} edits combined` : "";
    groups.push({
      label: `${p} (${types.map((t) => TYPE_LABEL[t] ?? t).join(", ")}${edits})`,
      kind: "file",
      path: p,
      actionIds: ids,
      types,
      patch: formatPatch(p, before, after),
      risk,
      reasons,
      isDelete,
    });
  }

  for (const s of shells) {
    const r = classifyAction(s, root);
    groups.push({
      label: `Shell: ${s.details.command ?? "(no command)"}`,
      kind: "shell",
      path: "shell",
      actionIds: [s.id],
      types: [s.type],
      patch: null,
      risk: r.level,
      reasons: r.reasons,
      command: s.details.command,
      isDelete: false,
    });
  }

  return groups;
}

/** Summary table of staged actions (type, path, risk). */
export function stagedSummaryTable(pending: ActionLog[], root: string = process.cwd()): string {
  const rows = pending.map((a) => {
    const r = classifyAction(a, root);
    return [
      TYPE_LABEL[a.type] ?? a.type,
      a.type === "shell_command" ? (a.details.command ?? "") : a.path,
      riskBadge(r.level),
    ];
  });
  return renderTable(["Type", "Path / command", "Risk"], rows, 70);
}

export function showGroup(g: ReviewGroup): void {
  console.log("");
  console.log(`${chalk.bold(g.label)}  ${riskBadge(g.risk)}`);
  if (g.kind === "shell") {
    console.log(chalk.dim("  Exact command that will run in the workspace root:"));
    console.log("  " + chalk.inverse(` ${g.command ?? ""} `));
    const destructive = g.reasons.filter((r) => r !== "runs a shell command");
    for (const r of destructive) console.log(chalk.red(`  ⚠ ${r}`));
    return;
  }
  if (g.kind === "folder") {
    console.log(chalk.dim("  A new directory will be created."));
    return;
  }
  if (g.isDelete) {
    console.log(chalk.red.bold(`  ⚠ This file will be DELETED: ${g.path}`));
  }
  if (g.patch) console.log(colorizePatch(g.patch, g.isDelete ? 40 : 400));
}

export interface ApprovalOptions {
  root?: string;
  /**
   * Ignore answers given faster than a human could read the question
   * (stray / repeated Enter keys, terminals that send Enter twice).
   * Defaults to on when attached to a real terminal.
   */
  guardFastAnswers?: boolean;
}

/** Answers quicker than this (ms) after a prompt appears are treated as accidental. */
export const MIN_DECISION_MS = 350;
const MAX_FAST_RETRIES = 3;

/**
 * Review staged changes. Offers approve-all / review one-by-one / reject-all,
 * shows colourised diffs, warns on deletions, shows shell commands verbatim,
 * requires an extra confirmation for HIGH-risk items and a final "Apply N
 * changes?" confirmation. Returns true if at least one change was approved.
 * Throws UserCancelledError on Ctrl+C (callers discard staging).
 */
export async function runApprovalFlow(
  tracker: ActionTracker,
  prompter: Prompter,
  options: ApprovalOptions = {},
): Promise<boolean> {
  const root = options.root ?? process.cwd();
  const guard = options.guardFastAnswers ?? Boolean(prompter.interactive && process.stdin.isTTY);

  /** Ask, but don't trust an instant answer: re-ask, and after repeated instant answers fall back to `safe`. */
  async function deliberate<T>(ask: () => Promise<T>, safe: T): Promise<T> {
    if (!guard) return ask();
    for (let i = 0; i < MAX_FAST_RETRIES; i++) {
      const started = Date.now();
      const answer = await ask();
      if (Date.now() - started >= MIN_DECISION_MS) return answer;
      console.log(chalk.yellow("  ↺ Ignored a very fast keypress (repeated Enter?). Please choose again."));
    }
    console.log(chalk.yellow("  Too many instant answers — treating this one as NOT approved."));
    return safe;
  }

  const pending = tracker.PendingMutation();
  if (pending.length === 0) {
    console.log(chalk.dim("\nNothing to approve.\n"));
    return false;
  }

  const groups = groupPending(pending, root);

  console.log(chalk.bold(`\n📝 Staged changes (${groups.length}) — nothing has been written yet\n`));
  console.log(stagedSummaryTable(pending, root));
  console.log("");

  const rejectAll = (reason: string) => {
    for (const a of pending) tracker.updateStatus(a.id, "rejected", false, reason);
  };

  const choice = await prompter.select({
    message: "How do you want to handle these changes?",
    options: [
      { value: "review", label: "Review one by one", hint: "see diffs, approve or reject each" },
      { value: "approve_all", label: "Approve all" },
      { value: "reject_all", label: "Reject all" },
    ],
    initialValue: "review",
  });

  if (choice === "reject_all") {
    rejectAll("rejected by user");
    console.log(chalk.yellow("\nAll changes rejected. Nothing was written.\n"));
    return false;
  }

  const decision = new Map<ReviewGroup, boolean>();

  if (choice === "approve_all") {
    for (const g of groups) decision.set(g, true);
  } else {
    for (const [i, g] of groups.entries()) {
      showGroup(g);
      while (true) {
        const opt = await deliberate(
          () =>
            prompter.select({
              message: `(${i + 1}/${groups.length}) ${g.label}`,
              options: [
                { value: "approve", label: "Approve this change" },
                { value: "reject", label: "Reject this change", hint: "default" },
                ...(g.patch ? [{ value: "diff" as const, label: "Show diff again" }] : []),
              ],
              initialValue: "reject",
            }),
          "reject" as const,
        );
        if (opt === "diff") {
          showGroup(g);
          continue;
        }
        decision.set(g, opt === "approve");
        break;
      }
    }
  }

  for (const g of groups) {
    if (!decision.get(g) || g.risk !== "high") continue;
    if (choice === "approve_all") showGroup(g);
    const why = g.reasons.length ? ` (${g.reasons.join("; ")})` : "";
    const sure = await deliberate(
      () =>
        prompter.confirm({
          message: chalk.red(`HIGH RISK: ${g.label}${why}. Really approve this?`),
          initialValue: false,
        }),
      false,
    );
    if (!sure) decision.set(g, false);
  }

  const approved = groups.filter((g) => decision.get(g));
  if (approved.length === 0) {
    rejectAll("rejected by user");
    console.log(chalk.yellow("\nNo changes approved. Nothing was written.\n"));
    return false;
  }

  const skipped = groups.filter((g) => !decision.get(g));
  console.log(chalk.bold("\nYour decisions:"));
  for (const g of approved) console.log(`  ${chalk.green("✓ apply")}  ${g.label}`);
  for (const g of skipped) console.log(`  ${chalk.dim("✗ skip ")}  ${chalk.dim(g.label)}`);
  console.log("");

  const final = await deliberate(
    () =>
      prompter.confirm({
        message: `Apply ${approved.length} change${approved.length === 1 ? "" : "s"} (skip ${skipped.length})?`,
        initialValue: false,
      }),
    false,
  );
  if (!final) {
    rejectAll("cancelled at final confirmation");
    console.log(chalk.yellow("\nNothing was written.\n"));
    return false;
  }

  for (const g of groups) {
    const ok = decision.get(g) === true;
    for (const id of g.actionIds) {
      tracker.updateStatus(id, ok ? "approved" : "rejected", ok, ok ? undefined : "rejected by user");
    }
  }
  return true;
}
