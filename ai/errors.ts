/**
 * Maps provider/SDK failures to short, human-friendly messages.
 * Uses duck typing so it works across duplicated package copies.
 */

export type AiErrorKind =
  | "missing_key"
  | "invalid_key"
  | "payment"
  | "forbidden"
  | "rate_limit"
  | "model_not_found"
  | "network"
  | "timeout"
  | "cancelled"
  | "no_output"
  | "unknown";

export interface FriendlyAiError {
  kind: AiErrorKind;
  title: string;
  hint: string;
  status?: number;
}

/** Thrown when no AI key is configured. */
export class MissingApiKeyError extends Error {
  constructor() {
    super("No AI API key is set");
    this.name = "MissingApiKeyError";
  }
}

export const FREE_TIER_NOTE =
  "Free OpenRouter models allow roughly 20 requests/minute and about 200 requests/day. " +
  "Wait a minute, switch model with `--model <id>`, or add credits on openrouter.ai.";

interface ErrorLike {
  name?: string;
  message?: string;
  statusCode?: number;
  status?: number;
  responseBody?: string;
  code?: string;
  cause?: unknown;
  lastError?: unknown;
  errors?: unknown[];
}

function asErrorLike(e: unknown): ErrorLike {
  return e && typeof e === "object" ? (e as ErrorLike) : { message: String(e) };
}

/** Unwrap RetryError → lastError, and follow `cause` chains for status codes. */
function unwrap(e: unknown): ErrorLike {
  let cur = asErrorLike(e);
  for (let i = 0; i < 6; i++) {
    if (cur.name === "AI_RetryError" && cur.lastError) {
      cur = asErrorLike(cur.lastError);
      continue;
    }
    if (cur.statusCode === undefined && cur.status === undefined && cur.cause) {
      const c = asErrorLike(cur.cause);
      if (c.statusCode !== undefined || c.status !== undefined || c.name === "AI_RetryError") {
        cur = c;
        continue;
      }
    }
    break;
  }
  return cur;
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function findCode(e: unknown): string | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 6 && cur && typeof cur === "object"; i++) {
    const c = (cur as ErrorLike).code;
    if (typeof c === "string") return c;
    cur = (cur as ErrorLike).cause;
  }
  return undefined;
}

/** Name of the AI service from the failing request's URL (falls back to a generic name). */
function serviceName(e: { url?: string } | undefined): string {
  const host = (() => { try { return new URL(String(e?.url ?? "")).hostname; } catch { return ""; } })();
  const map: Array<[RegExp, string]> = [[/openrouter/, "OpenRouter"], [/openai\.com/, "OpenAI"], [/anthropic/, "Anthropic"], [/googleapis|google/, "Google Gemini"], [/groq/, "Groq"], [/x\.ai/, "xAI"], [/deepseek/, "DeepSeek"], [/mistral/, "Mistral"], [/cerebras/, "Cerebras"], [/together/, "Together AI"], [/nvidia/, "NVIDIA NIM"], [/huggingface/, "Hugging Face"], [/fireworks/, "Fireworks AI"], [/perplexity/, "Perplexity"], [/localhost|127\.0\.0\.1/, "Your local AI server"]];
  for (const [re, name] of map) if (re.test(host)) return name;
  return host ? `The AI service (${host})` : "The AI service";
}

export function mapAiError(error: unknown): FriendlyAiError {
  const outer = asErrorLike(error);
  if (error instanceof MissingApiKeyError || outer.name === "MissingApiKeyError" || outer.name === "AI_LoadAPIKeyError") {
    return {
      kind: "missing_key",
      title: "No AI API key configured.",
      hint: "Run `saarthiclaw init` and paste any AI key (OpenAI, Claude, Gemini, Groq, OpenRouter…). Free keys: https://openrouter.ai/keys or https://aistudio.google.com/apikey",
    };
  }

  if (outer.name === "AI_NoOutputGeneratedError") {
    return {
      kind: "no_output",
      title: "The model finished without giving an answer.",
      hint: "This happens when a model keeps calling tools until it runs out of steps. Try again, ask a more specific question, or use a stronger model with `--model <id>`.",
    };
  }
  if (outer.name === "AI_NoObjectGeneratedError") {
    return {
      kind: "no_output",
      title: "The model did not return a valid plan.",
      hint: "Try again, or use a model that is better at structured output (e.g. `--model openai/gpt-4o-mini`).",
    };
  }

  if (outer.name === "AbortError" || outer.name === "RunCancelledError") {
    return { kind: "cancelled", title: "Cancelled.", hint: "Nothing was written." };
  }

  const e = unwrap(error);
  const status = e.statusCode ?? e.status;
  const who = serviceName(e as { url?: string });
  const isOr = who === "OpenRouter";
  const body = `${e.message ?? ""} ${e.responseBody ?? ""}`.toLowerCase();

  // Team AI (requests go through the team dashboard, which adds the Admin's key).
  if (/team ai key/.test(body)) {
    return {
      kind: "missing_key",
      title: "Your team has no AI key yet.",
      hint: "Ask the Admin to add it on the dashboard: Settings → Team AI. (Or run `saarthiclaw init` to use your own key.)",
      status,
    };
  }
  if (status === 401 && /access key is not valid|revoked/.test(body)) {
    return {
      kind: "invalid_key",
      title: "The team dashboard did not accept your access key.",
      hint: "Ask the Admin for a new key, then run `saarthiclaw team connect` again.",
      status,
    };
  }

  if (e.name === "TimeoutError" || /timed? ?out/.test(body) && status === undefined) {
    return {
      kind: "timeout",
      title: "The AI request timed out.",
      hint: "The model may be overloaded. Try again, or pick a faster model with `--model <id>`.",
    };
  }

  if (status === 401) {
    return {
      kind: "invalid_key",
      title: `${who} rejected the API key (401).`,
      hint: "Run `saarthiclaw init` to check or replace the key (it detects the provider automatically).",
      status,
    };
  }
  if (status === 402) {
    return {
      kind: "payment",
      title: `${who} says this request needs credits (402).`,
      hint: isOr ? "Use a `:free` model (e.g. qwen/qwen3-coder:free) or add credits at https://openrouter.ai/credits" : "Add credits/billing for this key with the provider, or switch to a free key (e.g. Google Gemini or OpenRouter :free models).",
      status,
    };
  }
  if (status === 403) {
    return {
      kind: "forbidden",
      title: `${who} refused the request (403).`,
      hint: "Your key may lack permission for this model, or the input was flagged by moderation. Try another model.",
      status,
    };
  }
  if (status === 429) {
    return {
      kind: "rate_limit",
      title: `Rate limited by ${who} (429), even after retrying with backoff.`,
      hint: isOr ? FREE_TIER_NOTE : "Wait a minute and try again, or switch model with `--model <id>`.",
      status,
    };
  }
  if (
    status === 404 ||
    (status === 400 && /(not a valid model|no endpoints found|model .*not (found|exist)|unknown model)/.test(body))
  ) {
    return {
      kind: "model_not_found",
      title: `That model is not available on ${who}.`,
      hint: isOr ? "Free model lineups rotate. Pick another with `saarthiclaw init` or `--model <id>` (see https://openrouter.ai/models?q=free)." : "Run `saarthiclaw init` to see the models your key can use, or pass `--model <id>`.",
      status,
    };
  }

  const code = findCode(error);
  if (
    (code && NETWORK_CODES.has(code)) ||
    /fetch failed|network|socket hang up|getaddrinfo/.test(body)
  ) {
    return {
      kind: "network",
      title: `Could not reach ${who} (network error).`,
      hint: "Check your internet connection, proxy or firewall, then try again.",
    };
  }

  if (status !== undefined && status >= 500) {
    return {
      kind: "unknown",
      title: `${who} had a server error (${status}).`,
      hint: "This is usually temporary — try again in a moment or switch model.",
      status,
    };
  }

  return {
    kind: "unknown",
    title: e.message?.split("\n")[0] || "Unexpected AI error.",
    hint: "Run with --debug for details, or `saarthiclaw doctor` to check your setup.",
    status,
  };
}

/** Number of automatic retries (with exponential backoff) the SDK performs on 429/5xx. */
export const AI_MAX_RETRIES = 3;
