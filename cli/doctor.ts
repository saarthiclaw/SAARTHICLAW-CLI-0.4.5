import { PROVIDERS } from "../ai/providers";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import chalk from "chalk";
import { teamAiFor } from "../team/store";
import type { ResolvedConfig } from "../config";
import { projectStateDir } from "../config/workspace";
import { maskSecret } from "../config/mask";
import { mapAiError } from "../ai";
import type { Session } from "../modes/session";
import { MIN_NODE, nodeVersionOk } from "./version";

export type CheckStatus = "pass" | "fail" | "warn" | "info";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  required: boolean;
}

const ICON: Record<CheckStatus, string> = {
  pass: chalk.green("✓"),
  fail: chalk.red("✖"),
  warn: chalk.yellow("⚠"),
  info: chalk.cyan("•"),
};

function src(cfg: ResolvedConfig, key: string): string {
  const s = cfg.sources[key];
  return s ? chalk.dim(` (from ${s})`) : "";
}

export function checkWritableStateDir(root: string): DoctorCheck {
  const dir = projectStateDir(root);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.doctor-${process.pid}.tmp`);
    fs.writeFileSync(probe, "ok");
    fs.rmSync(probe, { force: true });
    return { name: ".saarthiclaw/ writable", status: "pass", detail: dir, required: true };
  } catch (e) {
    return { name: ".saarthiclaw/ writable", status: "fail", detail: `${dir}: ${(e as Error).message}`, required: true };
  }
}

/** Static checks (no network). */
export function staticChecks(cfg: ResolvedConfig): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const nodeOk = nodeVersionOk();
  checks.push({
    name: "Node.js",
    status: nodeOk ? "pass" : "fail",
    detail: `v${process.versions.node}${nodeOk ? "" : ` — SaarthiClaw needs Node ≥ ${MIN_NODE}`}`,
    required: true,
  });
  checks.push({ name: "OS", status: "info", detail: `${os.type()} ${os.release()} (${process.platform}/${process.arch})`, required: false });
  checks.push({ name: "Project root", status: "info", detail: cfg.root, required: false });

  const found = [
    cfg.files.dotenv && `.env (${cfg.files.dotenv})`,
    cfg.files.project && `project config (${cfg.files.project})`,
    cfg.files.user && `user config (${cfg.files.user})`,
  ].filter(Boolean);
  checks.push({
    name: "Config sources",
    status: found.length ? "info" : "warn",
    detail: found.length ? found.join("; ") : "none found — run `saarthiclaw init`",
    required: false,
  });

  const teamAi = teamAiFor(cfg.root);
  checks.push({
    name: "AI API key",
    status: cfg.openrouterApiKey || teamAi || cfg.provider === "custom" ? "pass" : "fail",
    detail: teamAi
      ? `not needed — using the team's AI key through ${teamAi.server}`
      : cfg.openrouterApiKey
        ? `${maskSecret(cfg.openrouterApiKey)}${src(cfg, "openrouterApiKey")}`
        : "missing — run `saarthiclaw init` and paste any AI key (OpenAI, Claude, Gemini, Groq, OpenRouter…), or ask your team Admin for a Team AI key",
    required: true,
  });
  checks.push({ name: "AI provider", status: "info", detail: teamAi ? "team dashboard" : `${PROVIDERS[cfg.provider].name}${cfg.provider === "custom" ? ` (${cfg.aiBaseUrl})` : ""}`, required: false });
  checks.push({ name: "Model", status: "info", detail: `${cfg.model}${src(cfg, "model")}`, required: false });
  checks.push({
    name: "Firecrawl (web search)",
    status: "info",
    detail: cfg.firecrawlApiKey ? `configured ${maskSecret(cfg.firecrawlApiKey)}` : "not configured (optional)",
    required: false,
  });
  const tg = [cfg.telegramBotToken ? "token ✓" : "token ✗", cfg.telegramOwnerId ? "owner id ✓" : "owner id ✗"].join(", ");
  checks.push({
    name: "Telegram",
    status: cfg.telegramBotToken && cfg.telegramOwnerId ? "pass" : "info",
    detail: cfg.telegramBotToken || cfg.telegramOwnerId ? tg : "not configured (optional)",
    required: false,
  });
  checks.push({
    name: "Shell commands",
    status: "info",
    detail: cfg.allowShellExecution
      ? `enabled by default${src(cfg, "allowShellExecution")} — every command still needs approval`
      : "disabled by default (enable per run with --allow-shell)",
    required: false,
  });
  for (const w of cfg.warnings) checks.push({ name: "Deprecated setting", status: "warn", detail: w, required: false });
  checks.push(checkWritableStateDir(cfg.root));
  return checks;
}

/** One tiny live request to the configured model. */
export async function liveCheck(session: Session): Promise<DoctorCheck> {
  const name = "Live model call";
  if (!session.config.openrouterApiKey && !teamAiFor(session.root, session.env ?? process.env)) {
    return { name, status: "fail", detail: "skipped — no API key", required: true };
  }
  const started = Date.now();
  try {
    const { generateText } = await import("ai");
    await generateText({
      model: session.model(),
      prompt: "Reply with the single word: ok",
      maxOutputTokens: 16,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(30_000),
    });
    return { name, status: "pass", detail: `${session.config.model} answered in ${Date.now() - started} ms`, required: true };
  } catch (e) {
    const f = mapAiError(e);
    return { name, status: "fail", detail: `${f.title} ${f.hint}`, required: true };
  }
}

export function printChecks(checks: DoctorCheck[]): void {
  const width = Math.max(...checks.map((c) => c.name.length));
  for (const c of checks) console.log(`  ${ICON[c.status]} ${c.name.padEnd(width)}  ${c.detail}`);
}

/** Team link: key present and (when live) the dashboard answers. Optional — solo projects skip it. */
export async function checkTeam(session: Session, live: boolean): Promise<DoctorCheck | undefined> {
  const { readTeamLink, readKey } = await import("../team/store");
  const env = session.env ?? process.env;
  const link = readTeamLink(session.root, env);
  if (!link) return { name: "Team dashboard", status: "info", detail: "solo mode (not connected)", required: false };
  if (!readKey(link.server, session.root, env)) return { name: "Team dashboard", status: "warn", detail: `no key saved for ${link.server} — run \`saarthiclaw team connect\``, required: false };
  if (!live) return { name: "Team dashboard", status: "info", detail: `${link.server} (not contacted: --offline)`, required: false };
  try {
    const { TeamClient } = await import("../team/client");
    const me = await new TeamClient(link.server, readKey(link.server, session.root, env)!, session.teamFetch, 8000).whoami();
    return { name: "Team dashboard", status: "pass", detail: `${me.name} (${me.permissionLevel.replace("_", " ")}) at ${link.server}`, required: false };
  } catch (e) {
    return { name: "Team dashboard", status: "warn", detail: (e as Error).message, required: false };
  }
}

/** `saarthiclaw doctor` — returns the exit code (1 if a required check failed). */
export async function runDoctor(session: Session, opts: { live?: boolean } = {}): Promise<number> {
  console.log(chalk.bold("\n🩺 SaarthiClaw doctor\n"));
  const checks = staticChecks(session.config);
  printChecks(checks);
  const teamCheck = await checkTeam(session, opts.live !== false);
  if (teamCheck) {
    printChecks([teamCheck]);
    checks.push(teamCheck);
  }
  if (opts.live !== false) {
    process.stdout.write(chalk.dim("\n  Testing a live request (1 short call)…\n"));
    const live = await liveCheck(session);
    printChecks([live]);
    checks.push(live);
  }
  const failed = checks.filter((c) => c.required && c.status === "fail");
  console.log("");
  if (failed.length) {
    const onlyLive = failed.every((c) => c.name === "Live model call") && Boolean(session.config.openrouterApiKey);
    const advice = onlyLive ? " See the hint above." : " Run `saarthiclaw init` to fix configuration.";
    console.log(chalk.red(`${failed.length} required check${failed.length === 1 ? "" : "s"} failed.`) + chalk.dim(advice));
    console.log("");
    return 1;
  }
  console.log(chalk.green("Everything required looks good."));
  console.log("");
  return 0;
}
