import { DEFAULTS, DEFAULT_EXCLUDE_PATTERNS, type ResolvedConfig } from "../../config";

export type ActionType =
  | "file_create"
  | "file_modify"
  | "file_delete"
  | "folder_create"
  | "code_analysis"
  | "shell_command";

export type ActionStatus =
  | "pending"
  | "executed"
  | "approved"
  | "rejected"
  | "applied"
  | "failed"
  /** Sent to the team Admin for approval; nothing was written locally. */
  | "submitted";

export interface ActionLog {
  id: string;
  timestamp: Date;
  type: ActionType;
  path: string;

  details: {
    before?: string;
    after?: string;
    toolName?: string;
    toolResult?: string;
    error?: string;
    command?: string;
  };

  status: ActionStatus;
  userApproved?: boolean;
}

export interface AgentConfig {
  codebasePath: string;
  maxFileSizeToRead: number;
  maxToolOutputChars: number;
  excludePatterns: string[];
  skillsDirs: string[];
  tools: {
    allowShellExecution: boolean;
    allowFileModification: boolean;
    allowFileCreation: boolean;
    allowFolderCreation: boolean;
  };
}

/** Safe defaults: file staging allowed, shell execution OFF. */
export const defaultAgentConfig = (codebasePath: string = process.cwd()): AgentConfig => ({
  codebasePath,
  maxFileSizeToRead: DEFAULTS.maxFileSizeToRead,
  maxToolOutputChars: DEFAULTS.maxToolOutputChars,
  excludePatterns: [...DEFAULT_EXCLUDE_PATTERNS],
  skillsDirs: [],
  tools: {
    allowShellExecution: false,
    allowFileModification: true,
    allowFileCreation: true,
    allowFolderCreation: true,
  },
});

/** Build an executor config from the resolved user configuration. */
export function agentConfigFrom(
  cfg: ResolvedConfig,
  overrides: Partial<AgentConfig["tools"]> = {},
): AgentConfig {
  return {
    codebasePath: cfg.root,
    maxFileSizeToRead: cfg.maxFileSizeToRead,
    maxToolOutputChars: cfg.maxToolOutputChars,
    excludePatterns: [...cfg.excludePatterns],
    skillsDirs: [...cfg.skillsDirs],
    tools: {
      allowShellExecution: cfg.allowShellExecution,
      allowFileModification: true,
      allowFileCreation: true,
      allowFolderCreation: true,
      ...overrides,
    },
  };
}

/** Read-only variant used by Ask mode and the planner. */
export function readOnlyAgentConfig(cfg: ResolvedConfig): AgentConfig {
  return agentConfigFrom(cfg, {
    allowShellExecution: false,
    allowFileModification: false,
    allowFileCreation: false,
    allowFolderCreation: false,
  });
}

export function isMutationType(t: ActionType): boolean {
  return (
    t === "file_create" ||
    t === "file_modify" ||
    t === "file_delete" ||
    t === "shell_command" ||
    t === "folder_create"
  );
}
