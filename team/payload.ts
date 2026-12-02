import crypto from "node:crypto";
import fs from "node:fs";
import type { ActionLog } from "../modes/agent/types";
import { groupPending, type ReviewGroup } from "../modes/agent/approval";
import { composeBeforeAfter } from "../modes/agent/diff-view";
import { resolveInsideRoot } from "../modes/agent/path-safety";
import type { OutgoingItem } from "./client";
import { sha256Hex } from "./store";

/** One reviewable change (all edits to one path combined) ready to send to the dashboard. */
export interface StagedItem {
  group: ReviewGroup;
  actionIds: string[];
  item: OutgoingItem;
}

export function newBatchId(): string {
  return `b_${crypto.randomBytes(8).toString("hex")}`;
}

/** Hash of the file as it is on disk right now (null when it does not exist). */
export function diskHash(root: string, rel: string): string | null {
  const abs = resolveInsideRoot(root, rel);
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return null;
    return sha256Hex(fs.readFileSync(abs));
  } catch {
    return null;
  }
}

/**
 * Turn staged tracker actions into one item per path (and one per shell
 * command), each with the full new content and the hash of the file it was
 * based on, so the change can be applied later only if the file is unchanged.
 */
export function buildStagedItems(pending: ActionLog[], root: string): StagedItem[] {
  const out: StagedItem[] = [];
  for (const group of groupPending(pending, root)) {
    const acts = pending
      .filter((a) => group.actionIds.includes(a.id))
      .sort((x, y) => x.timestamp.getTime() - y.timestamp.getTime());

    if (group.kind === "shell") {
      out.push({ group, actionIds: group.actionIds, item: { type: "shell_command", command: group.command ?? "", baseHash: null, risk: group.risk } });
      continue;
    }
    if (group.kind === "folder") {
      out.push({ group, actionIds: group.actionIds, item: { type: "folder_create", path: group.path, baseHash: null, risk: group.risk } });
      continue;
    }

    const fileActs = acts.filter((a) => a.type !== "folder_create");
    const baseHash = diskHash(root, group.path);
    if (group.isDelete) {
      if (baseHash === null) continue; // created and deleted in the same run: nothing to do
      out.push({ group, actionIds: group.actionIds, item: { type: "file_delete", path: group.path, baseHash, diff: group.patch, risk: group.risk } });
      continue;
    }
    const { after } = composeBeforeAfter(fileActs);
    out.push({
      group,
      actionIds: group.actionIds,
      item: { type: baseHash === null ? "file_create" : "file_modify", path: group.path, after, baseHash, diff: group.patch, risk: group.risk },
    });
  }
  return out;
}

/** Short text describing staged changes, used when a Suggest-only member sends them as an idea. */
export function describeItems(items: StagedItem[]): string {
  return items
    .map((s) => (s.item.type === "shell_command" ? `run \`${s.item.command}\`` : `${s.item.type.replace("file_", "").replace("_create", " create")} ${s.item.path}`))
    .join(", ");
}
