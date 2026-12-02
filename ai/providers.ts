/**
 * AI providers SaarthiClaw can talk to. Every provider here offers an OpenAI-compatible
 * Chat Completions endpoint (with tool calling), so one client works for all of them:
 * OpenRouter, OpenAI, Anthropic (Claude), Google Gemini, Groq, xAI, DeepSeek, Mistral,
 * Cerebras, Together, plus any custom OpenAI-compatible server (Ollama, LM Studio, vLLM…).
 *
 * detectProviders(key)  → which providers the key can belong to (from its prefix)
 * detectAi(key)          → asks the providers, finds the right one, lists its models and picks a good default
 */

import { listGeminiModels } from "./gemini";

export type ProviderId =
  | "openrouter" | "openai" | "anthropic" | "google" | "groq" | "xai" | "deepseek" | "mistral" | "cerebras" | "together"
  | "nvidia" | "huggingface" | "fireworks" | "perplexity" | "custom";

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  baseURL: string;
  /** Default model if the live list cannot be fetched. */
  defaultModel: string;
  keysUrl: string;
  /** How the model list is fetched. */
  models: "openai" | "anthropic" | "openrouter" | "google";
  /** Recognises this provider's keys (undefined = no recognisable prefix). */
  keyPattern?: RegExp;
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  openrouter: { id: "openrouter", name: "OpenRouter", baseURL: "https://openrouter.ai/api/v1", defaultModel: "qwen/qwen3-coder:free", keysUrl: "https://openrouter.ai/keys", models: "openrouter", keyPattern: /^sk-or-/ },
  anthropic: { id: "anthropic", name: "Anthropic (Claude)", baseURL: "https://api.anthropic.com/v1", defaultModel: "claude-sonnet-4-5", keysUrl: "https://console.anthropic.com/settings/keys", models: "anthropic", keyPattern: /^sk-ant-/ },
  // Native Gemini API (see ai/gemini.ts): works with the new "AQ." keys and the older "AIza" keys.
  google: { id: "google", name: "Google Gemini", baseURL: "https://generativelanguage.googleapis.com/v1beta", defaultModel: "gemini-2.5-flash", keysUrl: "https://aistudio.google.com/apikey", models: "google", keyPattern: /^(AIza[0-9A-Za-z_-]{30,}|AQ\.[0-9A-Za-z_.-]{20,})$/ },
  groq: { id: "groq", name: "Groq", baseURL: "https://api.groq.com/openai/v1", defaultModel: "llama-3.3-70b-versatile", keysUrl: "https://console.groq.com/keys", models: "openai", keyPattern: /^gsk_/ },
  xai: { id: "xai", name: "xAI (Grok)", baseURL: "https://api.x.ai/v1", defaultModel: "grok-3-mini", keysUrl: "https://console.x.ai", models: "openai", keyPattern: /^xai-/ },
  cerebras: { id: "cerebras", name: "Cerebras", baseURL: "https://api.cerebras.ai/v1", defaultModel: "llama-3.3-70b", keysUrl: "https://cloud.cerebras.ai", models: "openai", keyPattern: /^csk-/ },
  together: { id: "together", name: "Together AI", baseURL: "https://api.together.xyz/v1", defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo", keysUrl: "https://api.together.ai/settings/api-keys", models: "openai", keyPattern: /^tgp_/ },
  nvidia: { id: "nvidia", name: "NVIDIA NIM", baseURL: "https://integrate.api.nvidia.com/v1", defaultModel: "meta/llama-3.3-70b-instruct", keysUrl: "https://build.nvidia.com", models: "openai", keyPattern: /^nvapi-/ },
  huggingface: { id: "huggingface", name: "Hugging Face", baseURL: "https://router.huggingface.co/v1", defaultModel: "meta-llama/Llama-3.3-70B-Instruct", keysUrl: "https://huggingface.co/settings/tokens", models: "openai", keyPattern: /^hf_/ },
  fireworks: { id: "fireworks", name: "Fireworks AI", baseURL: "https://api.fireworks.ai/inference/v1", defaultModel: "accounts/fireworks/models/llama-v3p3-70b-instruct", keysUrl: "https://fireworks.ai/account/api-keys", models: "openai", keyPattern: /^fw_/ },
  perplexity: { id: "perplexity", name: "Perplexity", baseURL: "https://api.perplexity.ai", defaultModel: "sonar", keysUrl: "https://www.perplexity.ai/settings/api", models: "openai", keyPattern: /^pplx-/ },
  openai: { id: "openai", name: "OpenAI", baseURL: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini", keysUrl: "https://platform.openai.com/api-keys", models: "openai", keyPattern: /^sk-(proj-|svcacct-|admin-|None-)/ },
  deepseek: { id: "deepseek", name: "DeepSeek", baseURL: "https://api.deepseek.com/v1", defaultModel: "deepseek-chat", keysUrl: "https://platform.deepseek.com/api_keys", models: "openai" },
  mistral: { id: "mistral", name: "Mistral", baseURL: "https://api.mistral.ai/v1", defaultModel: "mistral-small-latest", keysUrl: "https://console.mistral.ai/api-keys", models: "openai" },
  custom: { id: "custom", name: "Custom (OpenAI-compatible)", baseURL: "http://localhost:11434/v1", defaultModel: "llama3.1", keysUrl: "", models: "openai" },
};

export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

export function isProviderId(v: unknown): v is ProviderId {
  return typeof v === "string" && (PROVIDER_IDS as string[]).includes(v);
}

/** Providers this key may belong to, most likely first. */
export function detectProviders(key: string): ProviderInfo[] {
  const k = key.trim();
  for (const p of Object.values(PROVIDERS)) if (p.keyPattern?.test(k)) return [p];
  if (/^sk-[A-Za-z0-9]{32}$/.test(k) || /^sk-[a-f0-9]{32}$/.test(k)) return [PROVIDERS.deepseek, PROVIDERS.openai];
  if (/^sk-/.test(k)) return [PROVIDERS.openai, PROVIDERS.deepseek];
  if (/^[A-Za-z0-9]{32}$/.test(k)) return [PROVIDERS.mistral];
  return [PROVIDERS.openai, PROVIDERS.mistral];
}

/** Best guess without network: used at runtime when the provider was not saved. */
export function guessProvider(key: string | undefined): ProviderInfo {
  return key ? detectProviders(key)[0] ?? PROVIDERS.openai : PROVIDERS.openrouter;
}

const NOT_CHAT = /(embed|embedding|whisper|tts|transcribe|dall-e|image|imagen|veo|sora|audio|realtime|moderation|omni-moderation|search|similarity|babbage|davinci|guard|aqa|computer-use|learnlm|native-audio|live|-tts|speech|rerank)/i;

/** A rough "how good a default is this" score: chat-capable, newer, and the right tier. */
function score(provider: ProviderId, id: string): number {
  const m = id.toLowerCase();
  let s = 0;
  const ver = /(\d+)(?:[.-](\d))?/.exec(m.replace(/^[^/]*\//, ""));
  if (ver) s += Number(ver[1]) * 10 + (ver[2] ? Number(ver[2]) : 0);
  if (/preview|exp|experimental|beta|-\d{4}-\d{2}-\d{2}|\d{8}/.test(m)) s -= 6;
  if (/nano|lite|tiny|-1b|-3b|8b|mini-high/.test(m)) s -= 8;
  switch (provider) {
    case "anthropic": if (/sonnet/.test(m)) s += 30; if (/opus/.test(m)) s += 20; if (/haiku/.test(m)) s += 12; break;
    case "openai": if (/^gpt-/.test(m)) s += 25; if (/mini/.test(m)) s += 8; if (/^o\d/.test(m)) s += 5; if (/chat-latest|codex|oss|instruct|turbo|3\.5/.test(m)) s -= 15; break;
    case "google": if (/gemini/.test(m)) s += 25; if (/flash/.test(m)) s += 10; if (/pro/.test(m)) s += 6; if (/gemma|robotics|computer-use|learnlm|aqa|nano-banana/.test(m)) s -= 30; break;
    case "openrouter": if (/:free$/.test(m)) s += 40; if (/coder|code/.test(m)) s += 15; if (/qwen|deepseek|llama|gemini|gpt|claude|nemotron|mistral|glm|kimi/.test(m)) s += 5; break;
    case "groq": case "cerebras": case "together": case "nvidia": case "huggingface": case "fireworks": if (/70b|405b|qwen|deepseek|coder|gpt-oss/.test(m)) s += 15; if (/versatile|instruct/.test(m)) s += 5; break;
    case "deepseek": if (/deepseek-chat/.test(m)) s += 30; break;
    case "mistral": if (/latest/.test(m)) s += 10; if (/small|medium|codestral/.test(m)) s += 10; break;
    case "xai": if (/grok/.test(m)) s += 20; if (/mini|fast/.test(m)) s += 6; if (/image|vision/.test(m)) s -= 30; break;
  }
  return s;
}

/** Chat models first, best default first. */
export function rankModels(provider: ProviderId, ids: string[]): string[] {
  const clean = [...new Set(ids.map((i) => i.replace(/^models\//, "")).filter((i) => i && !NOT_CHAT.test(i)))];
  return clean.sort((a, b) => score(provider, b) - score(provider, a) || a.localeCompare(b));
}

export interface DetectResult {
  provider: ProviderInfo;
  baseURL: string;
  models: string[];
  model: string;
}

export class DetectError extends Error {
  constructor(message: string, readonly code: "KEY_REJECTED" | "UNREACHABLE" | "UNKNOWN" | "UNRECOGNISED") {
    super(message);
    this.name = "DetectError";
  }
}

type FetchLike = typeof fetch;

/** Fetch the model ids a key can use. Throws DetectError. */
export async function listModels(provider: ProviderInfo, key: string, opts: { baseURL?: string; fetchImpl?: FetchLike; signal?: AbortSignal } = {}): Promise<string[]> {
  const f = opts.fetchImpl ?? fetch;
  const base = (opts.baseURL || provider.baseURL).replace(/\/+$/, "");
  let res: Response;
  try {
    if (provider.models === "google") {
      const r = await listGeminiModels(key, { baseURL: base, fetchImpl: f, signal: opts.signal });
      if (r.status === 401) throw new DetectError(`${provider.name} rejected this key.`, "KEY_REJECTED");
      if (r.status !== 200) throw new DetectError(`${provider.name} answered ${r.status} when listing models.`, "UNKNOWN");
      return r.ids;
    }
    if (provider.models === "anthropic") {
      res = await f(`${base}/models?limit=100`, { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" }, signal: opts.signal });
    } else {
      res = await f(`${base}/models`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: opts.signal });
    }
  } catch (e) {
    if (e instanceof DetectError) throw e;
    throw new DetectError(`Could not reach ${provider.name} (${base}).`, "UNREACHABLE");
  }
  if (res.status === 401 || res.status === 403) throw new DetectError(`${provider.name} rejected this key.`, "KEY_REJECTED");
  if (!res.ok) throw new DetectError(`${provider.name} answered ${res.status} when listing models.`, "UNKNOWN");
  const body = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: string; name?: string; supported_parameters?: string[] }>; models?: Array<{ name?: string; id?: string }> };
  let rows = body.data ?? body.models ?? [];
  if (provider.models === "openrouter") rows = rows.filter((r) => !Array.isArray((r as { supported_parameters?: string[] }).supported_parameters) || (r as { supported_parameters: string[] }).supported_parameters.includes("tools"));
  return rows.map((r) => String(r.id ?? r.name ?? "")).filter(Boolean);
}

/**
 * Work out which provider a key belongs to and which models it can use.
 * `provider` / `baseURL` skip detection (e.g. a custom OpenAI-compatible server).
 */
export async function detectAi(key: string, opts: { provider?: ProviderId; baseURL?: string; fetchImpl?: FetchLike; timeoutMs?: number } = {}): Promise<DetectResult> {
  const candidates = opts.provider ? [PROVIDERS[opts.provider]] : detectProviders(key);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15000);
  let lastErr: unknown;
  try {
    for (const p of candidates) {
      try {
        const ids = await listModels(p, key, { baseURL: opts.baseURL, fetchImpl: opts.fetchImpl, signal: controller.signal });
        // OpenRouter's list is public: make sure the key itself is accepted.
        if (p.id === "openrouter") {
          const f = opts.fetchImpl ?? fetch;
          const r = await f(`${(opts.baseURL || p.baseURL).replace(/\/+$/, "")}/key`, { headers: { Authorization: `Bearer ${key}` }, signal: controller.signal }).catch(() => null);
          if (r && (r.status === 401 || r.status === 403)) throw new DetectError("OpenRouter rejected this key.", "KEY_REJECTED");
        }
        const models = rankModels(p.id, ids);
        return { provider: p, baseURL: (opts.baseURL || p.baseURL).replace(/\/+$/, ""), models, model: models[0] ?? p.defaultModel };
      } catch (e) {
        lastErr = e;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  if (!opts.provider && !candidates.some((p) => p.keyPattern?.test(key.trim()))) {
    throw new DetectError(`Could not recognise this key (tried ${candidates.map((p) => p.name).join(" and ")}).`, "UNRECOGNISED");
  }
  if (lastErr instanceof DetectError) throw lastErr;
  throw new DetectError("Could not recognise this key.", "UNKNOWN");
}

/** Env variable names that may hold an AI key, in the order they are checked. */
export const AI_KEY_ENV = ["SAARTHICLAW_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY", "XAI_API_KEY", "DEEPSEEK_API_KEY", "MISTRAL_API_KEY", "CEREBRAS_API_KEY", "TOGETHER_API_KEY", "NVIDIA_API_KEY", "HF_TOKEN", "FIREWORKS_API_KEY", "PERPLEXITY_API_KEY"] as const;

/** Provider implied by an env variable name, when it is a provider-specific one. */
export function providerFromEnvName(name: string): ProviderId | undefined {
  const map: Record<string, ProviderId> = { OPENROUTER_API_KEY: "openrouter", OPENAI_API_KEY: "openai", ANTHROPIC_API_KEY: "anthropic", GEMINI_API_KEY: "google", GOOGLE_API_KEY: "google", GROQ_API_KEY: "groq", XAI_API_KEY: "xai", DEEPSEEK_API_KEY: "deepseek", MISTRAL_API_KEY: "mistral", CEREBRAS_API_KEY: "cerebras", TOGETHER_API_KEY: "together", NVIDIA_API_KEY: "nvidia", HF_TOKEN: "huggingface", FIREWORKS_API_KEY: "fireworks", PERPLEXITY_API_KEY: "perplexity" };
  return map[name];
}
