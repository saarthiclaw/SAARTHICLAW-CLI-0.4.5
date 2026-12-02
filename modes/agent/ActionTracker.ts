import type { ActionLog, ActionStatus } from "./types";
import { isMutationType } from "./types";

export type TrackerEventKind = "staged" | "approved" | "rejected" | "applied" | "failed" | "submitted";

export interface TrackerEvent {
  kind: TrackerEventKind;
  action: Readonly<ActionLog>;
  mode: string;
  reason?: string;
}

export type TrackerListener = (event: TrackerEvent) => void;

const STATUS_EVENT: Partial<Record<ActionStatus, TrackerEventKind>> = {
  approved: "approved",
  rejected: "rejected",
  applied: "applied",
  failed: "failed",
  submitted: "submitted",
};

/**
 * In-memory log of everything the agent did or proposed during one run.
 * Mutations stay `pending` until the human decides. Subscribers receive one
 * event per lifecycle change (the audit log is one such subscriber; a
 * database could be another).
 */
export class ActionTracker {
  private actions: ActionLog[] = [];
  private listeners = new Set<TrackerListener>();
  private counter = 0;

  constructor(readonly mode: string = "agent") {}

  subscribe(listener: TrackerListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(kind: TrackerEventKind, action: ActionLog, reason?: string): void {
    if (!isMutationType(action.type)) return;
    for (const l of this.listeners) {
      try {
        l({ kind, action, mode: this.mode, reason });
      } catch {
        // A failing subscriber must never break the run.
      }
    }
  }

  log(
    entry: Omit<ActionLog, "id" | "timestamp"> & {
      id?: string;
      timestamp?: Date;
    },
  ): ActionLog {
    const action: ActionLog = {
      id: entry.id ?? `action_${++this.counter}`,
      timestamp: entry.timestamp ?? new Date(),
      type: entry.type,
      path: entry.path,
      details: { ...entry.details },
      status: entry.status,
      userApproved: entry.userApproved,
    };
    this.actions.push(action);
    if (action.status === "pending") this.emit("staged", action);
    return action;
  }

  getAction(): readonly ActionLog[] {
    return this.actions;
  }

  /** Alias of getAction(). */
  getActions(): readonly ActionLog[] {
    return this.actions;
  }

  PendingMutation(): ActionLog[] {
    return this.actions.filter((a) => isMutationType(a.type) && a.status === "pending");
  }

  /** Alias of PendingMutation(). */
  pendingMutations(): ActionLog[] {
    return this.PendingMutation();
  }

  updateStatus(id: string, status: ActionStatus, userApproved?: boolean, reason?: string): void {
    const a = this.actions.find((x) => x.id === id);
    if (!a) return;
    a.status = status;
    if (userApproved !== undefined) a.userApproved = userApproved;
    if (reason && (status === "failed" || status === "rejected")) a.details.error = reason;
    const kind = STATUS_EVENT[status];
    if (kind) this.emit(kind, a, reason);
  }

  /** Reject everything still pending (used on cancel / error). */
  discardPending(reason = "discarded"): number {
    const pending = this.PendingMutation();
    for (const a of pending) this.updateStatus(a.id, "rejected", false, reason);
    return pending.length;
  }
}
