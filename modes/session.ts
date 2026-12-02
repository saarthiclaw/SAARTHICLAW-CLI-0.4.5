import type { LanguageModel } from "ai";
import chalk from "chalk";
import type { ResolvedConfig } from "../config";
import { getAgentModel, getTeamModel, mapAiError } from "../ai";
import { teamAiFor } from "../team/store";
import type { Prompter } from "../tui/prompter";
import { buildProjectBrief } from "../context/project-context";
import { buildInstructions, type InstructionMode } from "../context/instructions";
import { mergeRules, readLocalRules, rulesBlock } from "../context/rules";
import { attachAuditLog } from "./agent/audit";
import { ActionTracker } from "./agent/ActionTracker";

/** Everything a mode needs to run, created once per CLI invocation. */
export interface Session {
  root: string;
  config: ResolvedConfig;
  prompter: Prompter;
  debug: boolean;
  /** Returns the chat model. Overridden with a mock model in tests. */
  model: () => LanguageModel;
  /** HTTP function for the team dashboard. Overridden in tests. */
  teamFetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Environment used for team credentials (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** How often `team sync --wait` polls the dashboard (ms). Lowered in tests. */
  teamPollMs?: number;
  /** Project rules from the team dashboard (set when the team context is resolved). */
  teamRules?: string[];
}

export function createSession(opts: {
  config: ResolvedConfig;
  prompter: Prompter;
  debug?: boolean;
  model?: () => LanguageModel;
  teamFetch?: Session["teamFetch"];
  env?: NodeJS.ProcessEnv;
  teamPollMs?: number;
}): Session {
  const { config } = opts;
  return {
    root: config.root,
    config,
    prompter: opts.prompter,
    debug: Boolean(opts.debug),
    model:
      opts.model ??
      (() => {
        // Team AI first (the Admin's key, through the dashboard); otherwise this computer's own key.
        const team = teamAiFor(config.root, opts.env ?? process.env);
        if (team) return getTeamModel(team.server, team.key, config.model);
        return getAgentModel({ apiKey: config.openrouterApiKey, model: config.model, provider: config.provider, baseURL: config.aiBaseUrl });
      }),
    teamFetch: opts.teamFetch,
    env: opts.env,
    teamPollMs: opts.teamPollMs,
  };
}

export function hasWebTools(session: Session): boolean {
  return Boolean(session.config.firecrawlApiKey);
}

/** Project rules for the AI: the team's (from the dashboard) plus `.saarthiclaw/rules.md`. */
export function projectRulesBlock(session: Session): string {
  return rulesBlock(mergeRules(session.teamRules ?? [], readLocalRules(session.root)));
}

/** System instructions for a mode, including the bounded project brief. */
export function instructionsFor(session: Session, mode: InstructionMode, allowShell: boolean): string {
  return buildInstructions({
    mode,
    root: session.root,
    brief: buildProjectBrief(session.root, session.config.context),
    hasWeb: hasWebTools(session),
    allowShell,
    projectRules: projectRulesBlock(session),
  });
}

/** New tracker for a mode with the audit-log subscriber attached. */
export function createTracker(session: Session, mode: string): ActionTracker {
  const tracker = new ActionTracker(mode);
  attachAuditLog(tracker, session.root, (e) => {
    if (session.debug) console.error(chalk.dim(`[debug] audit log write failed: ${String(e)}`));
  });
  return tracker;
}

/** Print a friendly error for an AI/provider failure. */
export function reportAiError(error: unknown, debug: boolean): void {
  const f = mapAiError(error);
  console.error(`\n${chalk.red("✖")} ${chalk.bold(f.title)}`);
  console.error(chalk.dim(`  ${f.hint}`));
  if (debug && error instanceof Error && error.stack) console.error(chalk.dim(error.stack));
  console.error("");
}

/** True when this folder can use AI: its own OpenRouter key, or the team's AI through the dashboard. */
export function hasAiAccess(session: Pick<Session, "config" | "root" | "env">): boolean {
  return Boolean(session.config.openrouterApiKey) || session.config.provider === "custom" || Boolean(teamAiFor(session.root, session.env ?? process.env));
}
