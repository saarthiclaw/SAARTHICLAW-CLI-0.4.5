import { AI_KEY_ENV, PROVIDERS, guessProvider, isProviderId, providerFromEnvName, type ProviderId } from "../ai/providers";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { readDotenvFile } from "./dotenv";
import { projectStateDir } from "./workspace";

export const DEFAULT_MODEL = "qwen/qwen3-coder:free";

export const MODEL_PRESETS = [
  "qwen/qwen3-coder:free",
  "openai/gpt-oss-120b:free",
  "openai/gpt-oss-20b:free",
] as const;

/** Exclusions applied to every tool call in addition to the secret blocklist. */
export const DEFAULT_EXCLUDE_PATTERNS = [
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".cache",
  "coverage",
  "*.log",
];

export const DEFAULTS = {
  model: DEFAULT_MODEL,
  allowShellExecution: false,
  maxSteps: { ask: 20, plan: 30, agent: 40 },
  maxFileSizeToRead: 1024 * 1024,
  maxToolOutputChars: 20_000,
  context: {
    maxReadmeChars: 1500,
    maxTreeLines: 150,
    maxTreeDepth: 3,
    maxBriefChars: 8000,
  },
} as const;

/** Schema for `.saarthiclaw/config.json` (project) and `~/.saarthiclaw/config.json` (user). */
export const configFileSchema = z
  .object({
    model: z.string().min(1),
    openrouterApiKey: z.string().min(1),
    /** AI provider id (openrouter, openai, anthropic, google, groq, …). Detected from the key when missing. */
    provider: z.enum(["openrouter", "openai", "anthropic", "google", "groq", "xai", "deepseek", "mistral", "cerebras", "together", "nvidia", "huggingface", "fireworks", "perplexity", "custom"]),
    /** Base URL for the "custom" provider (any OpenAI-compatible server, e.g. Ollama http://localhost:11434/v1). */
    aiBaseUrl: z.string().url(),
    firecrawlApiKey: z.string().min(1),
    telegramBotToken: z.string().min(1),
    telegramOwnerId: z.union([z.string().min(1), z.number().int()]),
    skillsDirs: z.array(z.string()),
    allowShellExecution: z.boolean(),
    maxSteps: z
      .object({
        ask: z.number().int().min(1).max(200),
        plan: z.number().int().min(1).max(200),
        agent: z.number().int().min(1).max(200),
      })
      .partial(),
    excludePatterns: z.array(z.string().min(1)),
    maxFileSizeToRead: z.number().int().min(1024),
    maxToolOutputChars: z.number().int().min(500),
    context: z
      .object({
        maxReadmeChars: z.number().int().min(0),
        maxTreeLines: z.number().int().min(0),
        maxTreeDepth: z.number().int().min(0).max(10),
        maxBriefChars: z.number().int().min(500),
      })
      .partial(),
  })
  .partial();

export type ConfigFile = z.infer<typeof configFileSchema>;

export type ConfigSource = "flag" | "env" | ".env" | "project" | "user" | "default";

export interface ResolvedConfig {
  root: string;
  /** The AI key (any provider; the name is kept for compatibility). */
  openrouterApiKey?: string;
  /** Which provider the key belongs to. */
  provider: ProviderId;
  /** Base URL to call (provider default, or aiBaseUrl for custom servers). */
  aiBaseUrl: string;
  model: string;
  firecrawlApiKey?: string;
  telegramBotToken?: string;
  telegramOwnerId?: string;
  skillsDirs: string[];
  allowShellExecution: boolean;
  maxSteps: { ask: number; plan: number; agent: number };
  excludePatterns: string[];
  maxFileSizeToRead: number;
  maxToolOutputChars: number;
  context: {
    maxReadmeChars: number;
    maxTreeLines: number;
    maxTreeDepth: number;
    maxBriefChars: number;
  };
  /** Where each top-level value came from (for `doctor`). */
  sources: Record<string, ConfigSource>;
  /** Paths of config sources that were found on disk. */
  files: { dotenv?: string; project?: string; user?: string };
  /** Non-fatal notes, e.g. deprecated variable names. */
  warnings: string[];
}

export interface ConfigFlags {
  model?: string;
  allowShell?: boolean;
}

export interface LoadConfigOptions {
  root: string;
  flags?: ConfigFlags;
  env?: NodeJS.ProcessEnv;
  /** Override for the user config directory (defaults to `~/.saarthiclaw`). */
  userDir?: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function userConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SAARTHICLAW_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), ".saarthiclaw");
}

export function projectConfigPath(root: string): string {
  return path.join(projectStateDir(root), "config.json");
}

export function readConfigFile(file: string): ConfigFile | undefined {
  if (!fs.existsSync(file)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new ConfigError(`Invalid JSON in ${file}: ${(e as Error).message}`);
  }
  const parsed = configFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  • ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new ConfigError(`Invalid settings in ${file}:\n${issues}`);
  }
  return parsed.data;
}

const ENV_KEYS = {
  openrouterApiKey: AI_KEY_ENV,
  model: ["SAARTHICLAW_MODEL", "OPENROUTER_DEFAULT_MODEL"],
  provider: ["SAARTHICLAW_PROVIDER"],
  aiBaseUrl: ["SAARTHICLAW_BASE_URL"],
  firecrawlApiKey: ["FIRECRAWL_API_KEY"],
  telegramBotToken: ["TELEGRAM_BOT_TOKEN"],
  telegramOwnerId: ["TELEGRAM_OWNER_ID", "TELEGRAM_BOT_ID"],
  skillsDirs: ["SKILLS_DIRS"],
} as const;

type EnvBackedKey = keyof typeof ENV_KEYS;

function nonEmpty(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const t = v.trim();
  return t ? t : undefined;
}

function splitDirs(v: string): string[] {
  return v
    .split(/[;:](?![\\/])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Resolve configuration. Precedence per key (first found wins):
 * CLI flags → real environment → project `.env` → `.saarthiclaw/config.json`
 * → `~/.saarthiclaw/config.json` → defaults.
 * `excludePatterns` is additive: defaults + project + user additions.
 */
export function loadConfig(opts: LoadConfigOptions): ResolvedConfig {
  const root = path.resolve(opts.root);
  const env = opts.env ?? process.env;
  const flags = opts.flags ?? {};
  const warnings: string[] = [];
  const sources: Record<string, ConfigSource> = {};

  const dotenvPath = path.join(root, ".env");
  const dotenv = readDotenvFile(dotenvPath);
  const projectPath = projectConfigPath(root);
  const project = readConfigFile(projectPath);
  const userPath = path.join(opts.userDir ?? userConfigDir(env), "config.json");
  const user = readConfigFile(userPath);

  const files: ResolvedConfig["files"] = {};
  if (dotenv) files.dotenv = dotenvPath;
  if (project) files.project = projectPath;
  if (user) files.user = userPath;

  let keyEnvName: string | undefined;
  const fromEnvLike = (
    key: EnvBackedKey,
    bag: Record<string, string | undefined> | undefined,
    label: ConfigSource,
  ): string | undefined => {
    if (!bag) return undefined;
    const names = ENV_KEYS[key];
    for (const name of names) {
      const v = nonEmpty(bag[name]);
      if (v !== undefined) {
        if (key === "openrouterApiKey") keyEnvName = name;
        if (name === "TELEGRAM_BOT_ID") {
          warnings.push(
            `TELEGRAM_BOT_ID (from ${label}) is deprecated — rename it to TELEGRAM_OWNER_ID.`,
          );
        }
        return v;
      }
    }
    return undefined;
  };

  const pickString = (
    key: EnvBackedKey,
    flagValue?: string,
  ): string | undefined => {
    const f = nonEmpty(flagValue);
    if (f !== undefined) {
      sources[key] = "flag";
      return f;
    }
    const e = fromEnvLike(key, env, "env");
    if (e !== undefined) {
      sources[key] = "env";
      return e;
    }
    const d = fromEnvLike(key, dotenv, ".env");
    if (d !== undefined) {
      sources[key] = ".env";
      return d;
    }
    const fileKey = key as keyof ConfigFile;
    const p = project?.[fileKey];
    if (p !== undefined && key !== "skillsDirs") {
      sources[key] = "project";
      return String(p);
    }
    const u = user?.[fileKey];
    if (u !== undefined && key !== "skillsDirs") {
      sources[key] = "user";
      return String(u);
    }
    return undefined;
  };

  const openrouterApiKey = pickString("openrouterApiKey");
  const providerRaw = pickString("provider");
  if (providerRaw && !isProviderId(providerRaw)) warnings.push(`Unknown AI provider "${providerRaw}" — detecting it from the key instead.`);
  const provider: ProviderId = isProviderId(providerRaw)
    ? providerRaw
    : (keyEnvName && providerFromEnvName(keyEnvName)) || guessProvider(openrouterApiKey).id;
  if (!isProviderId(providerRaw)) sources.provider = providerRaw ? "default" : sources.openrouterApiKey ?? "default";
  const aiBaseUrl = (pickString("aiBaseUrl") || PROVIDERS[provider].baseURL).replace(/\/+$/, "");
  let model = pickString("model", flags.model);
  if (!model) {
    model = provider === "openrouter" ? DEFAULTS.model : PROVIDERS[provider].defaultModel;
    sources.model = "default";
  }
  const firecrawlApiKey = pickString("firecrawlApiKey");
  const telegramBotToken = pickString("telegramBotToken");
  const telegramOwnerId = pickString("telegramOwnerId");

  let skillsDirs: string[] = [];
  const skillsEnv = fromEnvLike("skillsDirs", env, "env") ?? fromEnvLike("skillsDirs", dotenv, ".env");
  if (skillsEnv) {
    skillsDirs = splitDirs(skillsEnv);
    sources.skillsDirs = env.SKILLS_DIRS ? "env" : ".env";
  } else if (project?.skillsDirs) {
    skillsDirs = project.skillsDirs;
    sources.skillsDirs = "project";
  } else if (user?.skillsDirs) {
    skillsDirs = user.skillsDirs;
    sources.skillsDirs = "user";
  }

  let allowShellExecution: boolean = DEFAULTS.allowShellExecution;
  sources.allowShellExecution = "default";
  if (flags.allowShell) {
    allowShellExecution = true;
    sources.allowShellExecution = "flag";
  } else if (project?.allowShellExecution !== undefined) {
    allowShellExecution = project.allowShellExecution;
    sources.allowShellExecution = "project";
  } else if (user?.allowShellExecution !== undefined) {
    allowShellExecution = user.allowShellExecution;
    sources.allowShellExecution = "user";
  }

  const layered = <T>(pick: (c: ConfigFile) => T | undefined, fallback: T): T =>
    (project && pick(project)) ?? (user && pick(user)) ?? fallback;

  const maxSteps = {
    ask: layered((c) => c.maxSteps?.ask, DEFAULTS.maxSteps.ask),
    plan: layered((c) => c.maxSteps?.plan, DEFAULTS.maxSteps.plan),
    agent: layered((c) => c.maxSteps?.agent, DEFAULTS.maxSteps.agent),
  };

  const context = {
    maxReadmeChars: layered((c) => c.context?.maxReadmeChars, DEFAULTS.context.maxReadmeChars),
    maxTreeLines: layered((c) => c.context?.maxTreeLines, DEFAULTS.context.maxTreeLines),
    maxTreeDepth: layered((c) => c.context?.maxTreeDepth, DEFAULTS.context.maxTreeDepth),
    maxBriefChars: layered((c) => c.context?.maxBriefChars, DEFAULTS.context.maxBriefChars),
  };

  const excludePatterns = [
    ...new Set([
      ...DEFAULT_EXCLUDE_PATTERNS,
      ...(project?.excludePatterns ?? []),
      ...(user?.excludePatterns ?? []),
    ]),
  ];

  return {
    root,
    openrouterApiKey,
    provider,
    aiBaseUrl,
    model,
    firecrawlApiKey,
    telegramBotToken,
    telegramOwnerId,
    skillsDirs,
    allowShellExecution,
    maxSteps,
    excludePatterns,
    maxFileSizeToRead: layered((c) => c.maxFileSizeToRead, DEFAULTS.maxFileSizeToRead),
    maxToolOutputChars: layered((c) => c.maxToolOutputChars, DEFAULTS.maxToolOutputChars),
    context,
    sources,
    files,
    warnings,
  };
}

/** Merge settings into the project config file (non-secret settings only). */
export function writeProjectConfig(root: string, patch: ConfigFile): string {
  const file = projectConfigPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const current = fs.existsSync(file) ? (readConfigFile(file) ?? {}) : {};
  const next = configFileSchema.parse({ ...current, ...patch });
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n", "utf8");
  return file;
}
