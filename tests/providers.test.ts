import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generateText } from "ai";
import { detectProviders, detectAi, rankModels, DetectError, PROVIDERS } from "../ai/providers";
import { createAiClient } from "../ai/ai.config";
import { loadConfig } from "../config";
import { mapAiError } from "../ai/errors";
import { tmpDir } from "./helpers";

const ids = (key: string) => detectProviders(key).map((p) => p.id);

describe("AI providers: any key, detected automatically", () => {
  it("recognises keys by their prefix", () => {
    assert.deepEqual(ids("sk-or-v1-abc"), ["openrouter"]);
    assert.deepEqual(ids("sk-ant-api03-xyz"), ["anthropic"]);
    assert.deepEqual(ids("AIzaSyA1234567890abcdefghijklmnopqrstu"), ["google"]);
    assert.deepEqual(ids("AQ.Ab8RN6LxYz0123456789abcdefghijk_-"), ["google"]);
    assert.deepEqual(ids("gsk_abc123"), ["groq"]);
    assert.deepEqual(ids("xai-abc"), ["xai"]);
    assert.deepEqual(ids("sk-proj-abc"), ["openai"]);
    assert.deepEqual(ids("nvapi-abc"), ["nvidia"]);
    assert.deepEqual(ids("hf_abc"), ["huggingface"]);
    assert.deepEqual(ids("sk-abcdefabcdefabcdefabcdefabcdefab"), ["deepseek", "openai"], "plain 32-char sk- keys are probed");
  });

  it("ranks chat models and drops embeddings, audio and image models", () => {
    const r = rankModels("openai", ["text-embedding-3-small", "whisper-1", "dall-e-3", "gpt-4o-mini", "gpt-3.5-turbo", "gpt-4.1-mini", "tts-1"]);
    assert.deepEqual(r.slice(0, 2), ["gpt-4.1-mini", "gpt-4o-mini"]);
    assert.ok(!r.some((m) => /embed|whisper|dall|tts/.test(m)));
    assert.equal(rankModels("google", ["models/gemini-2.5-pro", "models/gemini-2.5-flash", "models/embedding-001", "models/gemma-3-4b-it"])[0], "gemini-2.5-flash");
    assert.equal(rankModels("anthropic", ["claude-3-5-haiku-20241022", "claude-sonnet-4-5", "claude-opus-4-1"])[0], "claude-sonnet-4-5");
    assert.equal(rankModels("openrouter", ["openai/gpt-4o", "qwen/qwen3-coder:free", "meta-llama/llama-3.3-70b-instruct:free"])[0], "qwen/qwen3-coder:free");
  });

  it("detectAi asks the provider for its models (Anthropic uses its own headers) and probes ambiguous keys", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      if (url.startsWith("https://api.anthropic.com")) return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-5" }, { id: "claude-3-5-haiku-20241022" }] }));
      if (url.startsWith("https://api.deepseek.com")) return new Response("{}", { status: 401 });
      if (url.startsWith("https://api.openai.com")) return new Response(JSON.stringify({ data: [{ id: "gpt-4o-mini" }, { id: "text-embedding-3-small" }] }));
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const a = await detectAi("sk-ant-api03-secret", { fetchImpl: fakeFetch });
    assert.equal(a.provider.id, "anthropic");
    assert.equal(a.model, "claude-sonnet-4-5");
    assert.equal(calls[0]!.headers["x-api-key"], "sk-ant-api03-secret");
    assert.equal(calls[0]!.headers["anthropic-version"], "2023-06-01");

    const o = await detectAi("sk-abcdefabcdefabcdefabcdefabcdefab", { fetchImpl: fakeFetch });
    assert.equal(o.provider.id, "openai", "DeepSeek refused the key, OpenAI accepted it");
    assert.deepEqual(o.models, ["gpt-4o-mini"]);

    await assert.rejects(detectAi("gsk_bad", { fetchImpl: (async () => new Response("{}", { status: 401 })) as typeof fetch }), (e: unknown) => e instanceof DetectError && e.code === "KEY_REJECTED");
  });

  it("config picks the provider from the env variable or the key, with that provider's default model", () => {
    const root = tmpDir();
    let c = loadConfig({ root, env: { ANTHROPIC_API_KEY: "sk-ant-x" }, userDir: root + "/u" });
    assert.equal(c.provider, "anthropic");
    assert.equal(c.aiBaseUrl, "https://api.anthropic.com/v1");
    assert.equal(c.model, PROVIDERS.anthropic.defaultModel);
    c = loadConfig({ root, env: { SAARTHICLAW_API_KEY: "AIzaSyA1234567890abcdefghijklmnopqrstu" }, userDir: root + "/u" });
    assert.equal(c.provider, "google");
    c = loadConfig({ root, env: { OPENROUTER_API_KEY: "sk-or-v1-x" }, userDir: root + "/u" });
    assert.equal(c.provider, "openrouter");
    assert.equal(c.model, "qwen/qwen3-coder:free", "old setups keep working unchanged");
    c = loadConfig({ root, env: { SAARTHICLAW_PROVIDER: "custom", SAARTHICLAW_BASE_URL: "http://localhost:11434/v1/" }, userDir: root + "/u" });
    assert.equal(c.provider, "custom");
    assert.equal(c.aiBaseUrl, "http://localhost:11434/v1");
  });

  it("one client talks to every provider: right URL, Bearer key, max_tokens for Claude", async () => {
    const seen: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      let raw = ""; req.on("data", (c) => (raw += c));
      req.on("end", () => {
        seen.push({ url: req.url ?? "", auth: String(req.headers.authorization ?? req.headers["x-goog-api-key"]), body: JSON.parse(raw) });
        res.writeHead(200, { "Content-Type": "application/json" });
        if (String(req.url).includes(":generateContent")) { res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "hi from gemini" }] }, finishReason: "STOP" }] })); return; }
        res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hello" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    try {
      const claude = createAiClient({ apiKey: "sk-ant-k", provider: "anthropic", baseURL: base });
      const out = await generateText({ model: claude("claude-sonnet-4-5"), prompt: "hi" });
      assert.equal(out.text, "hello");
      assert.equal(seen[0]!.url, "/v1/chat/completions");
      assert.equal(seen[0]!.auth, "Bearer sk-ant-k");
      assert.equal(seen[0]!.body.model, "claude-sonnet-4-5");
      assert.ok(Number(seen[0]!.body.max_tokens) > 0, "Claude needs max_tokens");

      const gem = createAiClient({ apiKey: "AQ.Ab8RN6testkey1234567890", provider: "google", baseURL: base });
      const g = await generateText({ model: gem("gemini-2.5-flash"), prompt: "hi" });
      assert.equal(g.text, "hi from gemini");
      assert.equal(seen[1]!.url, "/v1/models/gemini-2.5-flash:generateContent", "Gemini uses its native API");
      assert.equal(seen[1]!.auth, "AQ.Ab8RN6testkey1234567890", "key sent as x-goog-api-key, not Bearer");
      assert.ok(Array.isArray(seen[1]!.body.contents));
    } finally { server.close(); }
  });

  it("error messages name the real provider", () => {
    const err = Object.assign(new Error("HTTP 401"), { name: "AI_APICallError", statusCode: 401, url: "https://api.anthropic.com/v1/chat/completions", responseBody: "" });
    assert.match(mapAiError(err).title, /Anthropic rejected the API key/);
  });
});
