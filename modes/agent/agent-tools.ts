import { tool } from "ai";
import { z } from "zod";
import type { ToolExecutor } from "./tool-executor";

/** Tools that never change anything on disk. Shared by Ask, Plan, Agent and Telegram. */
export function createReadOnlyTools(executor: ToolExecutor) {
  return {
    read_file: tool({
      description:
        "Read a text file from the workspace. Use a path relative to the project root. Secret files (.env, keys) are blocked.",
      inputSchema: z.object({
        path: z.string().describe("Relative file path, e.g. src/index.ts"),
      }),
      execute: async ({ path: p }) => executor.readFile(p),
    }),

    list_files: tool({
      description: "List files and directories under a path (relative to the project root).",
      inputSchema: z.object({
        path: z.string().default("."),
        recursive: z.boolean().optional().default(false),
      }),
      execute: async ({ path: p, recursive }) => executor.listFiles(p, recursive ?? false),
    }),

    search_files: tool({
      description:
        "Find files matching a glob pattern (e.g. '*.ts', 'src/**/*.md'). Optional content substring filter.",
      inputSchema: z.object({
        root: z.string().default(".").describe("Directory to search, relative to the project root"),
        pattern: z.string().describe("Glob-like pattern using * and ** (forward slashes)"),
        content_contains: z.string().optional(),
      }),
      execute: async ({ root, pattern, content_contains }) =>
        executor.searchFiles(root, pattern, content_contains),
    }),

    analyze_codebase: tool({
      description: "Summarize structure: file counts, total size and most common extensions. Read-only.",
      inputSchema: z.object({
        path: z.string().default("."),
      }),
      execute: async ({ path: p }) => executor.analyzeCodebase(p),
    }),

    list_skills: tool({
      description: "List absolute paths to SKILL.md files under configured skill directories.",
      inputSchema: z.object({}),
      execute: async () => executor.listSkills(),
    }),

    read_skill: tool({
      description: "Read a SKILL.md file returned by list_skills.",
      inputSchema: z.object({
        path: z.string(),
      }),
      execute: async ({ path: p }) => executor.readSkill(p),
    }),
  };
}

export interface AgentToolOptions {
  /** Include the execute_shell tool. Off unless the user enabled shell for this session. */
  allowShell?: boolean;
}

/** Read-only tools plus staging tools. Nothing touches disk until approval. */
export function createAgentTools(executor: ToolExecutor, options: AgentToolOptions = {}) {
  const base = {
    ...createReadOnlyTools(executor),

    create_file: tool({
      description: "Stage creation of a new file (not written until the user approves).",
      inputSchema: z.object({
        path: z.string(),
        content: z.string(),
      }),
      execute: async ({ path: p, content }) => executor.createFile(p, content),
    }),

    modify_file: tool({
      description:
        "Stage a full-file replacement for an existing file (pending approval). Provide the complete new contents.",
      inputSchema: z.object({
        path: z.string(),
        content: z.string().describe("Complete new file contents"),
      }),
      execute: async ({ path: p, content }) => executor.modifyFile(p, content),
    }),

    delete_file: tool({
      description: "Stage deletion of a file (pending approval).",
      inputSchema: z.object({
        path: z.string(),
      }),
      execute: async ({ path: p }) => executor.deleteFile(p),
    }),

    create_folder: tool({
      description: "Stage creation of a directory tree (pending approval).",
      inputSchema: z.object({
        path: z.string().describe("Relative directory path"),
      }),
      execute: async ({ path: p }) => executor.createFolder(p),
    }),
  };

  if (!options.allowShell) return base;

  return {
    ...base,
    execute_shell: tool({
      description:
        "Queue a shell command to run in the workspace root after the user approves it. " +
        "Use only when necessary (e.g. installing a dependency, running tests).",
      inputSchema: z.object({
        command: z.string().describe("A single command line"),
      }),
      execute: async ({ command }) => executor.queueShell(command),
    }),
  };
}
