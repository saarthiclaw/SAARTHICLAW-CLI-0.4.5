import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { DEFAULT_MODEL, loadConfig } from "../config";
import { findWorkspaceRoot } from "../config/workspace";
import { MissingApiKeyError } from "./errors";
import { PROVIDERS, guessProvider, type ProviderId } from "./providers";
import { geminiFetch } from "./gemini";

export interface AgentModelOptions {
  apiKey?: string;
  model?: string;
  provider?: ProviderId;
  baseURL?: string;
}

/**
 * One OpenAI-compatible client for every provider. The OpenRouter client only adds
 * OpenRouter-specific fields when they are configured, so its requests are plain
 * Chat Completions calls that OpenAI, Anthropic, Gemini, Groq, … all accept.
 */
export function createAiClient(opts: { apiKey: string; provider: ProviderId; baseURL?: string }) {
  const info = PROVIDERS[opts.provider];
  return createOpenRouter({
    apiKey: opts.apiKey || "none",
    baseURL: (opts.baseURL || info.baseURL).replace(/\/+$/, ""),
    headers: opts.provider === "openrouter" ? { "HTTP-Referer": "https://github.com/hritik0447/SaarthiClaw", "X-Title": "SaarthiClaw" } : {},
    // Claude's API needs max_tokens on every request.
    ...(opts.provider === "anthropic" ? { extraBody: { max_tokens: 8192 } } : {}),
    // Gemini is called through its native API (new "AQ." keys are rejected by its OpenAI-compatible endpoint).
    ...(opts.provider === "google" ? { fetch: geminiFetch(opts.apiKey, opts.baseURL || info.baseURL) } : {}),
  });
}

/**
 * Team AI: talk to OpenRouter through the team dashboard, which adds the Admin's key and picks the
 * model. Only the team access key is sent; no AI key is needed on this computer.
 */
export function getTeamModel(server: string, accessKey: string, modelId?: string): LanguageModel {
  const provider = createOpenRouter({
    apiKey: accessKey,
    baseURL: `${server}/api/cli/ai`,
    headers: { "X-Title": "SaarthiClaw" },
  });
  return provider(modelId || DEFAULT_MODEL);
}

/**
 * The single public entry point for obtaining the chat model.
 *
 * With no arguments it resolves configuration from the current workspace
 * (env → .env → config files). Throws `MissingApiKeyError` (mapped to a
 * friendly "run saarthiclaw init" message) when no key is available.
 */
export function getAgentModel(options: AgentModelOptions = {}): LanguageModel {
  let apiKey = options.apiKey?.trim();
  let modelId = options.model?.trim();
  let provider = options.provider;
  let baseURL = options.baseURL;

  if (!apiKey || !modelId || !provider) {
    const cfg = loadConfig({ root: findWorkspaceRoot() });
    if (!apiKey) { apiKey = cfg.openrouterApiKey; provider ||= cfg.provider; baseURL ||= cfg.aiBaseUrl; }
    modelId ||= cfg.model;
  }
  provider ||= guessProvider(apiKey).id;

  // A local OpenAI-compatible server (Ollama, LM Studio) may not need a key.
  if (!apiKey && provider !== "custom") throw new MissingApiKeyError();

  const client = createAiClient({ apiKey: apiKey ?? "", provider, baseURL });
  return client(modelId || (provider === "openrouter" ? DEFAULT_MODEL : PROVIDERS[provider].defaultModel));
}
