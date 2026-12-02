import { UserFacingError } from "../cli/errors";

export type PermissionLevel = "admin" | "trusted" | "needs_approval" | "suggest_only";

export const LEVEL_LABEL: Record<PermissionLevel, string> = {
  admin: "Admin",
  trusted: "Trusted",
  needs_approval: "Needs approval",
  suggest_only: "Suggest only",
};

export interface Me {
  role: "admin" | "member";
  name: string;
  memberId: number | null;
  permissionLevel: PermissionLevel;
  project: { id: number; name: string; status: "active" | "paused" | "completed"; linked?: boolean } | null;
  policy: { allowFileModification: boolean; allowShellExecution: boolean; teamAi?: boolean; teamAiModel?: string };
  /** Project rules for the AI (dashboard → Settings → AI project rules). */
  rules?: string[];
  myPending: number;
  myApproved: number;
  unreadMessages: number;
  pendingApprovals?: number;
  inbox?: number;
}

export type RemoteActionType = "file_create" | "file_modify" | "file_delete" | "folder_create" | "shell_command";

export interface RemoteAction {
  id: number;
  type: RemoteActionType;
  path: string | null;
  command: string | null;
  status: "pending" | "approved" | "rejected" | "executed" | "failed";
  risk: "low" | "medium" | "high";
  diff: string | null;
  after: string | null;
  baseHash: string | null;
  batchId: string | null;
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  rejectReason: string | null;
  executedAt: string | null;
  resultMessage: string | null;
}

export interface OutgoingItem {
  type: RemoteActionType;
  path?: string;
  command?: string;
  after?: string;
  baseHash: string | null;
  diff?: string | null;
  risk: "low" | "medium" | "high";
  ok?: boolean;
  message?: string;
}

export interface BatchBody {
  task: string;
  summary?: string;
  batchId: string;
  items: OutgoingItem[];
}

export interface InboxItem {
  id: number;
  authorName: string;
  message: string;
  adminNote: string | null;
  createdAt: string;
  forwardedAt: string | null;
}

export interface ProjectSnapshot {
  name: string;
  rootPath: string;
  techStack: { version: string; scripts: Record<string, string>; dependencies: string[]; devDependencies: string[] };
  signals: Record<string, boolean | number>;
  readmeExcerpt: string;
  fileTree: string;
}

export interface WorkspaceFileChange { path: string; after: string | null; afterHash: string | null }
export interface WorkspaceChanges {
  latestVersionId: number;
  snapshot?: Array<{ path: string; content: string; hash: string }>;
  versions?: Array<{ id: number; message: string; authorName: string; files: WorkspaceFileChange[] }>;
}
export interface WorkspacePushChange { path: string; content: string | null; baseHash: string | null }

/** An error the dashboard returned (wrong key, not allowed, project paused…). */
export class TeamApiError extends UserFacingError {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    hint?: string,
  ) {
    super(message, hint);
    this.name = "TeamApiError";
  }
}

/** The dashboard could not be reached at all. */
export class TeamNetworkError extends UserFacingError {
  constructor(server: string, detail: string) {
    super(
      `Can't reach the team dashboard at ${server}.`,
      `${detail}\nCheck that the dashboard is running (\`npm start\` in saarthiclaw-web) and that this computer can reach that address.`,
    );
    this.name = "TeamNetworkError";
  }
}

const HINTS: Record<string, string> = {
  INVALID_KEY: "Ask the Admin for a new key, then run `saarthiclaw team connect` again.",
  SUGGEST_ONLY: "Use `saarthiclaw team suggest \"your idea\"` — the Admin decides whether to pass it to the agent.",
  PROJECT_LOCKED: "Ask the Admin to set the project back to Active on the dashboard.",
  NO_PROJECT: "The Admin links the project by running `saarthiclaw team connect` inside the project folder.",
  LOCKED_OUT: "Too many wrong keys were tried from this network. Wait, then check the key.",
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Thin client for the dashboard's `/api/cli` routes. */
export class TeamClient {
  constructor(
    readonly server: string,
    private readonly key: string,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
    private readonly timeoutMs = 20_000,
  ) {}

  private async call<T>(method: "GET" | "POST", pathname: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.server}/api/cli${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.key}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
      const detail =
        err.name === "TimeoutError"
          ? `No answer within ${Math.round(this.timeoutMs / 1000)} seconds.`
          : err.cause?.code
            ? `${err.cause.code}${err.cause.message ? `: ${err.cause.message}` : ""}`
            : (err.message ?? String(e));
      throw new TeamNetworkError(this.server, detail);
    }

    let payload: { ok?: boolean; data?: T; error?: { code?: string; message?: string; fields?: Record<string, string> } } | undefined;
    try {
      payload = (await response.json()) as typeof payload;
    } catch {
      payload = undefined;
    }
    if (!response.ok || !payload?.ok) {
      const code = payload?.error?.code ?? `HTTP_${response.status}`;
      let message = payload?.error?.message ?? `The dashboard answered with HTTP ${response.status}.`;
      const fields = payload?.error?.fields;
      if (fields) message += " " + Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join("; ");
      if (!payload && response.status === 404) message = "This address does not look like a SaarthiClaw dashboard (no /api/cli).";
      throw new TeamApiError(message, response.status, code, HINTS[code]);
    }
    return payload.data as T;
  }

  whoami(): Promise<Me> {
    return this.call("GET", "/whoami");
  }
  pushProject(snapshot: ProjectSnapshot): Promise<{ id: number; name: string }> {
    return this.call("POST", "/project", snapshot);
  }
  propose(body: BatchBody): Promise<{ ids: number[]; status: string }> {
    return this.call("POST", "/proposals", body);
  }
  recordApplied(body: BatchBody): Promise<{ ids: number[] }> {
    return this.call("POST", "/applied", body);
  }
  myActions(): Promise<RemoteAction[]> {
    return this.call("GET", "/actions");
  }
  reportResult(id: number, ok: boolean, message: string): Promise<RemoteAction> {
    return this.call("POST", `/actions/${id}/result`, { ok, message: message.slice(0, 500) });
  }
  suggest(message: string): Promise<{ id: number }> {
    return this.call("POST", "/suggestions", { message });
  }
  inbox(): Promise<InboxItem[]> {
    return this.call("GET", "/inbox");
  }
  inboxDone(id: number): Promise<{ id: number; done: boolean }> {
    return this.call("POST", `/inbox/${id}/done`);
  }
  /** Website copy of the project: everything after `since` (or a full snapshot when since=0). */
  workspace(since: number): Promise<WorkspaceChanges> {
    return this.call("GET", `/workspace?since=${Math.max(0, Math.floor(since))}`);
  }
  /** Admin / Trusted: send laptop edits to the website copy as one version. */
  pushWorkspace(changes: WorkspacePushChange[], message?: string): Promise<{ version: { id: number; files: string[] } | null }> {
    return this.call("POST", "/workspace/push", { changes, message });
  }
  invite(
    name: string,
    permissionLevel?: Exclude<PermissionLevel, "admin">,
    regenerate = false,
  ): Promise<{ member: { id: number; name: string; permissionLevel: string }; key: string; regenerated?: boolean }> {
    return this.call("POST", "/members", { name, permissionLevel, ...(regenerate ? { regenerate: true } : {}) });
  }
}
