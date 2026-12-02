/**
 * Native Google Gemini adapter.
 *
 * Google AI Studio now issues "AQ." keys, which the OpenAI-compatible endpoint
 * (/v1beta/openai) rejects. This module speaks Gemini's own generateContent API and
 * exposes it as an OpenAI Chat Completions endpoint, so the rest of SaarthiClaw does
 * not change. It works for both the new AQ. keys and the older AIza keys.
 */

export const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";

type FetchLike = (input: any, init?: any) => Promise<Response>;
/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

/** Gemini 3 needs the "thought signature" of a tool call sent back; we carry it inside the call id. */
const SIG_SEP = "__sig__";
const SKIP_SIG = "skip_thought_signature_validator";

export function geminiBase(baseURL?: string): string {
  return String(baseURL || GEMINI_BASE).replace(/\/+$/, "").replace(/\/openai$/, "");
}

function rand(): string { return Math.random().toString(36).slice(2, 12); }

function textOf(content: Json): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : p?.type === "text" ? String(p.text ?? "") : "")).join("");
  return content == null ? "" : String(content);
}

function parseArgs(s: Json): Json {
  if (s && typeof s === "object") return s;
  try { return s ? JSON.parse(String(s)) : {}; } catch { return {}; }
}

function cleanSchema(schema: Json): Json {
  if (!schema || typeof schema !== "object") return { type: "object", properties: {} };
  const { $schema: _drop, ...rest } = schema;
  return rest;
}

/** OpenAI Chat Completions request -> Gemini generateContent request. */
export function toGeminiRequest(body: Json): Json {
  const system: string[] = [];
  const contents: Json[] = [];
  const names = new Map<string, string>();
  const push = (role: "user" | "model", parts: Json[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };

  for (const m of body?.messages ?? []) {
    if (m.role === "system" || m.role === "developer") { const t = textOf(m.content); if (t) system.push(t); continue; }
    if (m.role === "assistant") {
      const parts: Json[] = [];
      const t = textOf(m.content);
      if (t) parts.push({ text: t });
      (m.tool_calls ?? []).forEach((c: Json, i: number) => {
        const id = String(c.id ?? "");
        const sig = id.includes(SIG_SEP) ? id.slice(id.indexOf(SIG_SEP) + SIG_SEP.length) : "";
        names.set(id, c.function?.name);
        const part: Json = { functionCall: { name: c.function?.name, args: parseArgs(c.function?.arguments) } };
        if (sig) part.thoughtSignature = sig; else if (i === 0) part.thoughtSignature = SKIP_SIG;
        parts.push(part);
      });
      push("model", parts);
      continue;
    }
    if (m.role === "tool") {
      const name = names.get(String(m.tool_call_id)) || m.name || "tool";
      push("user", [{ functionResponse: { name, response: { result: textOf(m.content) } } }]);
      continue;
    }
    const parts: Json[] = [];
    if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p?.type === "text") parts.push({ text: String(p.text ?? "") });
        else if (p?.type === "image_url") {
          const mm = /^data:([^;]+);base64,(.*)$/s.exec(String(p.image_url?.url ?? ""));
          if (mm) parts.push({ inlineData: { mimeType: mm[1], data: mm[2] } });
        }
      }
    } else { const t = textOf(m.content); if (t) parts.push({ text: t }); }
    push("user", parts);
  }

  const req: Json = { contents };
  if (system.length) req.systemInstruction = { parts: [{ text: system.join("\n\n") }] };

  const decls = (body?.tools ?? [])
    .filter((t: Json) => t?.function?.name)
    .map((t: Json) => ({ name: t.function.name, description: t.function.description || "", parametersJsonSchema: cleanSchema(t.function.parameters) }));
  if (decls.length) {
    req.tools = [{ functionDeclarations: decls }];
    const tc = body.tool_choice;
    const mode = tc === "none" ? "NONE" : tc === "required" ? "ANY" : tc && typeof tc === "object" ? "ANY" : "AUTO";
    req.toolConfig = { functionCallingConfig: { mode, ...(tc && typeof tc === "object" && tc.function?.name ? { allowedFunctionNames: [tc.function.name] } : {}) } };
  }

  const gen: Json = {};
  if (typeof body?.temperature === "number") gen.temperature = body.temperature;
  if (typeof body?.top_p === "number") gen.topP = body.top_p;
  const max = body?.max_completion_tokens ?? body?.max_tokens;
  if (typeof max === "number") gen.maxOutputTokens = max;
  if (body?.stop) gen.stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body?.response_format?.type === "json_object" || body?.response_format?.type === "json_schema") gen.responseMimeType = "application/json";
  if (Object.keys(gen).length) req.generationConfig = gen;
  return req;
}

function finishReason(reason: string | undefined, hasCalls: boolean): string {
  if (hasCalls) return "tool_calls";
  if (reason === "MAX_TOKENS") return "length";
  if (reason === "SAFETY" || reason === "RECITATION" || reason === "PROHIBITED_CONTENT" || reason === "BLOCKLIST") return "content_filter";
  return "stop";
}

function usageOf(u: Json): Json {
  if (!u) return undefined;
  const prompt = u.promptTokenCount ?? 0, completion = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: u.totalTokenCount ?? prompt + completion };
}

function partsOf(json: Json): { text: string; calls: Json[]; reason?: string } {
  const cand = json?.candidates?.[0];
  let text = "";
  const calls: Json[] = [];
  for (const p of cand?.content?.parts ?? []) {
    if (p.thought) continue;
    if (typeof p.text === "string") text += p.text;
    if (p.functionCall) {
      calls.push({
        id: `call_${rand()}${p.thoughtSignature ? SIG_SEP + p.thoughtSignature : ""}`,
        type: "function",
        function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
      });
    }
  }
  const reason = cand?.finishReason || (json?.promptFeedback?.blockReason ? "SAFETY" : undefined);
  return { text, calls, reason };
}

/** Gemini generateContent response -> OpenAI chat.completion. */
export function fromGeminiResponse(json: Json, model: string): Json {
  const { text, calls, reason } = partsOf(json);
  return {
    id: `chatcmpl-${rand()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text || (calls.length ? null : ""), ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finishReason(reason, calls.length > 0) }],
    usage: usageOf(json?.usageMetadata),
  };
}

const JSON_HEADERS = { "content-type": "application/json" };

async function errorResponse(res: Response): Promise<Response> {
  const j: Json = await res.json().catch(() => ({}));
  const msg = String(j?.error?.message || `Google Gemini returned ${res.status}`);
  const detail = `${msg} ${j?.error?.status ?? ""} ${JSON.stringify(j?.error?.details ?? "")}`;
  let status = res.status;
  // Gemini reports a bad key as 400 INVALID_ARGUMENT (or 401/403); callers expect 401.
  if (/API[_ ]?KEY|UNAUTHENTICATED|ACCESS_TOKEN|api key not valid/i.test(detail) && (status === 400 || status === 401 || status === 403)) status = 401;
  return new Response(JSON.stringify({ error: { message: msg, code: status } }), { status, headers: JSON_HEADERS });
}

/** Gemini SSE stream -> OpenAI chat.completion.chunk SSE stream. */
function streamResponse(upstream: Response, model: string): Response {
  const id = `chatcmpl-${rand()}`, created = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const reader = (upstream.body as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let buf = "", first = true, toolIndex = 0, sawCalls = false, reason: string | undefined, usage: Json, finished = false;
  const chunk = (delta: Json, finish: string | null, extra: Json = {}) =>
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;

  const convert = (j: Json): string => {
    const { text, calls, reason: r } = partsOf(j);
    if (r) reason = r;
    if (j?.usageMetadata) usage = usageOf(j.usageMetadata);
    let out = "";
    const role = first ? { role: "assistant" } : {};
    if (text) { out += chunk({ ...role, content: text }, null); first = false; }
    if (calls.length) {
      sawCalls = true;
      out += chunk({ ...(first ? { role: "assistant" } : {}), tool_calls: calls.map((c) => ({ index: toolIndex++, ...c })) }, null);
      first = false;
    }
    return out;
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      for (;;) {
        if (finished) { ctrl.close(); return; }
        const { value, done } = await reader.read();
        if (done) {
          finished = true;
          ctrl.enqueue(enc.encode(chunk(first ? { role: "assistant", content: "" } : {}, finishReason(reason, sawCalls), usage ? { usage } : {}) + "data: [DONE]\n\n"));
          ctrl.close();
          return;
        }
        buf += dec.decode(value, { stream: true });
        let out = "", nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          try { out += convert(JSON.parse(data)); } catch { /* skip a malformed event */ }
        }
        if (out) { ctrl.enqueue(enc.encode(out)); return; }
      }
    },
    cancel() { void reader.cancel(); },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

/** Run one OpenAI-style chat completion request against Gemini; returns an OpenAI-style Response. */
export async function geminiChat(opts: { apiKey: string; body: Json; baseURL?: string; signal?: AbortSignal; fetchImpl?: FetchLike }): Promise<Response> {
  const f = opts.fetchImpl ?? fetch;
  const model = String(opts.body?.model || "gemini-2.5-flash").replace(/^models\//, "").replace(/^google\//, "");
  const stream = !!opts.body?.stream;
  const url = `${geminiBase(opts.baseURL)}/models/${encodeURIComponent(model)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
  const res = await f(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
    body: JSON.stringify(toGeminiRequest(opts.body)),
    signal: opts.signal,
  });
  if (!res.ok) return errorResponse(res);
  if (stream) return streamResponse(res, model);
  const json = await res.json();
  return new Response(JSON.stringify(fromGeminiResponse(json, model)), { status: 200, headers: JSON_HEADERS });
}

/** A fetch() that turns "…/chat/completions" calls into native Gemini calls (for the AI SDK client). */
export function geminiFetch(apiKey: string, baseURL?: string, fetchImpl?: FetchLike): typeof fetch {
  const f = fetchImpl ?? fetch;
  return (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "");
    if (!/\/chat\/completions$/.test(url.split("?")[0] ?? "")) return f(input, init);
    let body: Json = {};
    try { body = JSON.parse(String(init?.body ?? "{}")); } catch { body = {}; }
    return geminiChat({ apiKey, body, baseURL, signal: init?.signal, fetchImpl: f });
  }) as typeof fetch;
}

/** List chat-capable Gemini models (ids without the "models/" prefix). */
export async function listGeminiModels(apiKey: string, opts: { baseURL?: string; signal?: AbortSignal; fetchImpl?: FetchLike } = {}): Promise<{ status: number; ids: string[] }> {
  const f = opts.fetchImpl ?? fetch;
  const res = await f(`${geminiBase(opts.baseURL)}/models?pageSize=1000`, { headers: { "x-goog-api-key": apiKey }, signal: opts.signal });
  if (!res.ok) {
    const j: Json = await res.json().catch(() => ({}));
    const detail = `${j?.error?.message ?? ""} ${j?.error?.status ?? ""} ${JSON.stringify(j?.error?.details ?? "")}`;
    const bad = res.status === 401 || res.status === 403 || (res.status === 400 && /API[_ ]?KEY|api key not valid/i.test(detail));
    return { status: bad ? 401 : res.status, ids: [] };
  }
  const body: Json = await res.json().catch(() => ({}));
  const ids = (body.models ?? [])
    .filter((m: Json) => !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes("generateContent"))
    .map((m: Json) => String(m.name || "").replace(/^models\//, ""))
    .filter(Boolean);
  return { status: 200, ids };
}
