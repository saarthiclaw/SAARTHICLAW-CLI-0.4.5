import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import * as clack from "@clack/prompts";
import {
  DEFAULT_MODEL,
  MODEL_PRESETS,
  loadConfig,
  projectConfigPath,
  writeProjectConfig,
  type ResolvedConfig,
} from "../config";
import { writeDotenvFile } from "../config/dotenv";
import { ensureGitignore } from "../config/gitignore";
import { maskSecret } from "../config/mask";
import type { Prompter } from "../tui/prompter";
import { DetectError, PROVIDERS, PROVIDER_IDS, detectAi, type DetectResult, type ProviderId } from "../ai/providers";

export const GITIGNORE_ENTRIES = [".env", ".saarthiclaw/"];
export const SCRIPT_NAME = "saarthiclaw";
export const SCRIPT_VALUE = "saarthiclaw wakeup";

export interface InitOptions {
  root: string;
  prompter: Prompter;
  env?: NodeJS.ProcessEnv;
  userDir?: string;
  /** Print the clack intro/outro frame (off in tests). */
  decorate?: boolean;
  /** Key → provider + models detection (injectable for tests). */
  detect?: typeof detectAi;
}

export interface InitResult {
  wroteEnvKeys: string[];
  configFile: string;
  gitignoreChanged: boolean;
  scriptAdded: boolean;
  cancelled: boolean;
}

type SecretChoice = { action: "keep" } | { action: "set"; value: string } | { action: "remove" };

async function askSecret(
  prompter: Prompter,
  label: string,
  current: string | undefined,
  opts: { required: boolean; hint?: string },
): Promise<SecretChoice> {
  if (current) {
    const choice = await prompter.select({
      message: `${label}: currently ${maskSecret(current)}`,
      options: [
        { value: "keep", label: "Keep current value" },
        { value: "set", label: "Replace it" },
        ...(opts.required ? [] : [{ value: "remove" as const, label: "Remove it" }]),
      ],
      initialValue: "keep",
    });
    if (choice === "keep") return { action: "keep" };
    if (choice === "remove") return { action: "remove" };
  }
  const value = await prompter.password({
    message: `${label}${opts.hint ? chalk.dim(` (${opts.hint})`) : ""}`,
    validate: (v) => (opts.required && !v.trim() ? "Required" : undefined),
  });
  if (!value.trim()) return { action: "keep" };
  return { action: "set", value: value.trim() };
}

function detectIndent(json: string): string | number {
  const m = /^[ \t]+(?=")/m.exec(json);
  return m ? m[0] : 2;
}

/** Add `"saarthiclaw": "saarthiclaw wakeup"` to package.json scripts. Returns true if changed. */
export function addPackageScript(root: string): boolean {
  const file = path.join(root, "package.json");
  if (!fs.existsSync(file)) return false;
  const raw = fs.readFileSync(file, "utf8");
  const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
  if (pkg.scripts?.[SCRIPT_NAME]) return false;
  pkg.scripts = { ...(pkg.scripts ?? {}), [SCRIPT_NAME]: SCRIPT_VALUE };
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const out = JSON.stringify(pkg, null, detectIndent(raw)).replace(/\n/g, eol) + (raw.endsWith("\n") ? eol : "");
  fs.writeFileSync(file, out, "utf8");
  return true;
}

function hasPackageScript(root: string): boolean | undefined {
  const file = path.join(root, "package.json");
  if (!fs.existsSync(file)) return undefined;
  try {
    const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as { scripts?: Record<string, string> };
    return Boolean(pkg.scripts?.[SCRIPT_NAME]);
  } catch {
    return undefined;
  }
}

function sourceNote(cfg: ResolvedConfig, key: string): string {
  const s = cfg.sources[key];
  return s && s !== ".env" && s !== "default" ? chalk.dim(` [from ${s}]`) : "";
}

/**
 * Interactive, idempotent one-time setup. Secrets go to the project `.env`,
 * non-secret settings to `.saarthiclaw/config.json`, and both are added to
 * `.gitignore` (without duplicating lines).
 */
export async function runInit(opts: InitOptions): Promise<InitResult> {
  const { root, prompter } = opts;
  const decorate = opts.decorate ?? false;
  const current = loadConfig({ root, env: opts.env ?? process.env, userDir: opts.userDir });
  const envFile = path.join(root, ".env");
  const cfgFile = projectConfigPath(root);

  if (decorate) clack.intro(chalk.bold.cyan(" SaarthiClaw setup "));
  console.log(
    [
      `Project: ${chalk.bold(root)}`,
      "",
      "This will create or update:",
      `  • ${chalk.cyan(".env")}                      secrets (API keys, tokens) ${fs.existsSync(envFile) ? chalk.dim("(exists)") : ""}`,
      `  • ${chalk.cyan(".saarthiclaw/config.json")}  non-secret settings ${fs.existsSync(cfgFile) ? chalk.dim("(exists)") : ""}`,
      `  • ${chalk.cyan(".gitignore")}                adds .env and .saarthiclaw/ if missing`,
      "",
      chalk.dim("Re-running is safe: current values are shown (secrets masked) and you only change what you want."),
      "",
    ].join("\n"),
  );

  const envUpdates: Record<string, string | undefined> = {};

  // An older OPENROUTER_API_KEY line in .env is cleared when a new key is saved, so only one key is used.
  const clearOldKey = () => {
    const raw = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : "";
    if (/^\s*(export\s+)?OPENROUTER_API_KEY\s*=/m.test(raw)) envUpdates.OPENROUTER_API_KEY = "";
  };

  // AI provider + key (any provider: detected from the key)
  const detect = opts.detect ?? detectAi;
  console.log(chalk.dim("Use any AI: OpenAI, Anthropic (Claude), Google Gemini, Groq, xAI, DeepSeek, Mistral, OpenRouter (free models: https://openrouter.ai/keys)…"));
  const source = await prompter.select<"key" | "custom">({
    message: "How do you want to connect an AI?",
    options: [
      { value: "key", label: "Paste an API key", hint: "the provider and models are detected automatically" },
      { value: "custom", label: "Local / custom server", hint: "Ollama, LM Studio, vLLM or any OpenAI-compatible URL" },
    ],
    initialValue: current.provider === "custom" ? "custom" : "key",
  });

  let provider: ProviderId = current.provider;
  let aiBaseUrl: string | undefined = current.provider === "custom" ? current.aiBaseUrl : undefined;
  let detected: DetectResult | undefined;
  let keyToUse = current.openrouterApiKey;

  if (source === "custom") {
    provider = "custom";
    aiBaseUrl = (await prompter.text({
      message: "Server URL (OpenAI-compatible, ends with /v1)",
      initialValue: aiBaseUrl || PROVIDERS.custom.baseURL,
      validate: (v) => (/^https?:\/\/\S+$/.test(v.trim()) ? undefined : "Enter a URL like http://localhost:11434/v1"),
    })).trim().replace(/\/+$/, "");
    const k = await askSecret(prompter, "API key for that server", current.provider === "custom" ? current.openrouterApiKey : undefined, { required: false, hint: "leave empty if it needs none" });
    if (k.action === "set") { keyToUse = k.value; envUpdates.SAARTHICLAW_API_KEY = k.value; }
    if (k.action === "remove") { keyToUse = undefined; envUpdates.SAARTHICLAW_API_KEY = ""; }
    try { detected = await detect(keyToUse ?? "", { provider: "custom", baseURL: aiBaseUrl }); } catch { detected = undefined; }
  } else {
    for (let attempt = 0; attempt < 3; attempt++) {
      const k = await askSecret(prompter, "AI API key" + sourceNote(current, "openrouterApiKey"), attempt === 0 ? current.openrouterApiKey : undefined, {
        required: true,
        hint: "sk-…, sk-ant-…, AQ.… or AIza…, gsk_…, xai-…, sk-or-…",
      });
      if (k.action === "set") keyToUse = k.value;
      if (!keyToUse) break;
      console.log(chalk.dim("Checking the key and loading its models…"));
      try {
        detected = await detect(keyToUse);
        provider = detected.provider.id;
        if (k.action === "set") { envUpdates.SAARTHICLAW_API_KEY = keyToUse; clearOldKey(); }
        console.log(chalk.green(`✓ ${detected.provider.name} key — ${detected.models.length} model${detected.models.length === 1 ? "" : "s"} available.`));
        break;
      } catch (e) {
        const rejected = e instanceof DetectError && e.code === "KEY_REJECTED";
        console.log(chalk.yellow(`⚠ ${(e as Error).message}${rejected ? " Check it and paste it again." : " Choose the provider yourself:"}`));
        if (rejected) { keyToUse = current.openrouterApiKey; continue; }
        // Offline or unknown: let the person pick the provider by hand.
        provider = await prompter.select<ProviderId>({
          message: "Which provider is this key from?",
          options: PROVIDER_IDS.filter((p) => p !== "custom").map((p) => ({ value: p, label: PROVIDERS[p].name })),
          initialValue: provider === "custom" ? "openrouter" : provider,
        });
        if (k.action === "set") { envUpdates.SAARTHICLAW_API_KEY = keyToUse; clearOldKey(); }
        try { detected = await detect(keyToUse, { provider }); console.log(chalk.green(`✓ ${detected.provider.name} — ${detected.models.length} models available.`)); }
        catch { console.log(chalk.dim("Could not load the model list; you can type the model name.")); }
        break;
      }
    }
    aiBaseUrl = undefined;
  }

  // Model: the best detected ones first; the current one and a custom id are always offered.
  const providerDefault = provider === "openrouter" ? DEFAULT_MODEL : PROVIDERS[provider].defaultModel;
  const currentModel = current.provider === provider && current.model ? current.model : (detected?.model ?? providerDefault);
  const suggestions = detected?.models.length ? detected.models.slice(0, 10) : provider === "openrouter" ? [...(MODEL_PRESETS as readonly string[])] : [providerDefault];
  const modelChoice = await prompter.select<string>({
    message: `Which ${PROVIDERS[provider].name} model?`,
    options: [
      ...suggestions.map((m, i) => ({ value: m, label: m, hint: i === 0 && detected ? "recommended" : m === currentModel ? "current" : undefined })),
      ...(suggestions.includes(currentModel) ? [] : [{ value: currentModel, label: currentModel, hint: "current" }]),
      { value: "__custom__", label: "Type another model id…" },
    ],
    initialValue: suggestions.includes(currentModel) ? currentModel : suggestions[0],
  });
  let model = modelChoice;
  if (modelChoice === "__custom__") {
    model = (await prompter.text({
      message: "Model id",
      placeholder: providerDefault,
      validate: (v) => (/^[\w./:@-]{2,120}$/.test(v.trim()) ? undefined : "Letters, numbers and . / : @ - only"),
    })).trim();
  }
  if (provider === "openrouter") console.log(chalk.dim("Tip: OpenRouter's free models (:free) rotate and are rate-limited; pick another any time with saarthiclaw init."));

  // Firecrawl (optional)
  const wantsWeb = current.firecrawlApiKey
    ? true
    : await prompter.confirm({ message: "Enable web search with Firecrawl? (optional)", initialValue: false });
  if (wantsWeb) {
    const fc = await askSecret(prompter, "Firecrawl API key", current.firecrawlApiKey, {
      required: false,
      hint: "https://firecrawl.dev",
    });
    if (fc.action === "set") envUpdates.FIRECRAWL_API_KEY = fc.value;
    if (fc.action === "remove") envUpdates.FIRECRAWL_API_KEY = "";
  }

  // Telegram (optional)
  const hasTelegram = Boolean(current.telegramBotToken || current.telegramOwnerId);
  const wantsTelegram = await prompter.confirm({
    message: "Set up Telegram remote control? (optional)",
    initialValue: hasTelegram,
  });
  if (wantsTelegram) {
    const tok = await askSecret(prompter, "Telegram bot token", current.telegramBotToken, {
      required: false,
      hint: "from @BotFather",
    });
    if (tok.action === "set") envUpdates.TELEGRAM_BOT_TOKEN = tok.value;
    if (tok.action === "remove") envUpdates.TELEGRAM_BOT_TOKEN = "";
    const owner = (
      await prompter.text({
        message: "Your numeric Telegram user id (owner; get it from @userinfobot)",
        initialValue: current.telegramOwnerId ?? "",
        validate: (v) => (!v.trim() || /^\d+$/.test(v.trim()) ? undefined : "Digits only"),
      })
    ).trim();
    if (owner && owner !== current.telegramOwnerId) envUpdates.TELEGRAM_OWNER_ID = owner;
  }

  // Shell permission
  const allowShell = await prompter.confirm({
    message: "Allow the agent to propose shell commands by default? (each still needs your approval)",
    initialValue: current.allowShellExecution,
  });

  // package.json script
  let scriptAdded = false;
  const scriptState = hasPackageScript(root);
  let wantsScript = false;
  if (scriptState === false) {
    wantsScript = await prompter.confirm({
      message: `Add "${SCRIPT_NAME}": "${SCRIPT_VALUE}" to package.json scripts?`,
      initialValue: true,
    });
  }

  const changedKeys = Object.keys(envUpdates);
  const summary = [
    "",
    chalk.bold("About to write:"),
    `  .env: ${changedKeys.length ? changedKeys.map((k) => `${k}=${envUpdates[k] ? maskSecret(envUpdates[k]) : "(removed)"}`).join(", ") : chalk.dim("no changes")}`,
    `  .saarthiclaw/config.json: provider=${provider}${aiBaseUrl ? ` (${aiBaseUrl})` : ""}, model=${model}, allowShellExecution=${allowShell}`,
    `  .gitignore: ensure ${GITIGNORE_ENTRIES.join(", ")}`,
    ...(wantsScript ? [`  package.json: scripts.${SCRIPT_NAME}`] : []),
    "",
  ].join("\n");
  console.log(summary);

  const ok = await prompter.confirm({ message: "Write these changes?", initialValue: true });
  if (!ok) {
    if (decorate) clack.outro(chalk.yellow("Nothing was written."));
    return { wroteEnvKeys: [], configFile: cfgFile, gitignoreChanged: false, scriptAdded: false, cancelled: true };
  }

  if (changedKeys.length || !fs.existsSync(envFile)) writeDotenvFile(envFile, envUpdates);
  const configFile = writeProjectConfig(root, { provider, aiBaseUrl, model, allowShellExecution: allowShell });
  const gitignoreChanged = ensureGitignore(root, GITIGNORE_ENTRIES);
  if (wantsScript) scriptAdded = addPackageScript(root);

  const runHint = scriptAdded || scriptState === true ? "npm run saarthiclaw" : "npx saarthiclaw wakeup";
  if (decorate) clack.outro(`${chalk.green("All set!")} Start with ${chalk.bold(runHint)} — or check things with ${chalk.bold("npx saarthiclaw doctor")}.`);
  else console.log(chalk.green(`All set! Start with ${runHint}`));
  console.log(chalk.dim(`Working with a team? Link this project to your dashboard: ${chalk.bold("npx saarthiclaw team connect <dashboard-url>")}`));

  return { wroteEnvKeys: changedKeys, configFile, gitignoreChanged, scriptAdded, cancelled: false };
}
