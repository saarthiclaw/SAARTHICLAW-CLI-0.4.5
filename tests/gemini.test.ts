import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generateText, streamText, tool, stepCountIs } from "ai";
import { z } from "zod";
import { toGeminiRequest, fromGeminiResponse, geminiChat, listGeminiModels } from "../ai/gemini";
import { createAiClient } from "../ai/ai.config";
import { detectAi } from "../ai/providers";

/** A fake Gemini server: first turn asks for a tool, second turn answers. */
function fakeGemini() {
  const seen: Array<{ url: string; key: string; body: any }> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const key = String(req.headers["x-goog-api-key"] ?? "");
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ url: req.url ?? "", key, body });
      if (key !== "AQ.good-key-0123456789abcdef") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } }));
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/v1beta/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [
          { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent", "countTokens"] },
          { name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
          { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
          { name: "models/gemma-3-27b-it", supportedGenerationMethods: ["generateContent"] },
        ] }));
        return;
      }
      const hadToolResult = (body.contents ?? []).some((c: any) => c.parts?.some((p: any) => p.functionResponse));
      const parts = hadToolResult
        ? [{ text: "The file says: hello world" }]
        : [{ functionCall: { name: "read_file", args: { path: "a.txt" } }, thoughtSignature: "SIG123" }];
      const payload = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 } };
      if (String(req.url).includes("streamGenerateContent")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (hadToolResult) {
          res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "The file says: " }] } }] })}\r\n\r\n`);
          res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "hello world" }] }, finishReason: "STOP" }], usageMetadata: payload.usageMetadata })}\r\n\r\n`);
        } else res.write(`data: ${JSON.stringify(payload)}\r\n\r\n`);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  return { server, seen };
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1beta`;
}

const readFile = tool({ description: "Read a file", inputSchema: z.object({ path: z.string() }), execute: async () => "hello world" });

describe("Gemini native adapter", () => {
  it("converts OpenAI messages and tools to Gemini", () => {
    const req = toGeminiRequest({
      model: "gemini-2.5-flash", temperature: 0.2, max_tokens: 100, tool_choice: "none",
      messages: [
        { role: "system", content: "Be careful." },
        { role: "user", content: "read a.txt" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1__sig__ABC", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
        { role: "tool", tool_call_id: "call_1__sig__ABC", content: "hello" },
      ],
      tools: [{ type: "function", function: { name: "read_file", description: "Read", parameters: { $schema: "x", type: "object", properties: { path: { type: "string" } } } } }],
    });
    assert.deepEqual(req.systemInstruction, { parts: [{ text: "Be careful." }] });
    assert.equal(req.contents[1].role, "model");
    assert.equal(req.contents[1].parts[0].thoughtSignature, "ABC", "thought signature is sent back");
    assert.deepEqual(req.contents[2].parts[0].functionResponse, { name: "read_file", response: { result: "hello" } });
    assert.equal(req.tools[0].functionDeclarations[0].parametersJsonSchema.$schema, undefined);
    assert.equal(req.toolConfig.functionCallingConfig.mode, "NONE");
    assert.deepEqual(req.generationConfig, { temperature: 0.2, maxOutputTokens: 100 });
  });

  it("converts a Gemini answer to OpenAI format", () => {
    const out = fromGeminiResponse({ candidates: [{ content: { parts: [{ text: "thinking", thought: true }, { functionCall: { name: "x", args: { a: 1 } }, thoughtSignature: "S" }] }, finishReason: "STOP" }] }, "m");
    const msg = out.choices[0].message;
    assert.equal(out.choices[0].finish_reason, "tool_calls");
    assert.equal(msg.content, null, "thoughts are not shown as the answer");
    assert.match(msg.tool_calls[0].id, /__sig__S$/);
    assert.equal(msg.tool_calls[0].function.arguments, '{"a":1}');
  });

  it("runs a full tool loop through the AI SDK (generate + stream) with an AQ. key", async () => {
    const { server, seen } = fakeGemini();
    const base = await listen(server);
    try {
      const gem = createAiClient({ apiKey: "AQ.good-key-0123456789abcdef", provider: "google", baseURL: base });
      const out = await generateText({ model: gem("gemini-2.5-flash"), prompt: "read a.txt", tools: { read_file: readFile }, stopWhen: stepCountIs(3) });
      assert.equal(out.text, "The file says: hello world");
      assert.equal(seen[1]!.body.contents[1].parts[0].thoughtSignature, "SIG123");

      const s = streamText({ model: gem("gemini-2.5-flash"), prompt: "read a.txt", tools: { read_file: readFile }, stopWhen: stepCountIs(3) });
      let text = "";
      for await (const t of s.textStream) text += t;
      assert.equal(text, "The file says: hello world");
      assert.ok(seen.some((r) => r.url.includes("streamGenerateContent?alt=sse")));
    } finally { server.close(); }
  });

  it("reports a bad key as 401 and lists only chat models", async () => {
    const { server } = fakeGemini();
    const base = await listen(server);
    try {
      const bad = await geminiChat({ apiKey: "AQ.wrong", baseURL: base, body: { model: "gemini-2.5-flash", messages: [{ role: "user", content: "hi" }] } });
      assert.equal(bad.status, 401);
      assert.equal((await listGeminiModels("AQ.wrong", { baseURL: base })).status, 401);
      const r = await detectAi("AQ.good-key-0123456789abcdef", { baseURL: base });
      assert.equal(r.provider.id, "google");
      assert.ok(!r.models.includes("text-embedding-004"));
      assert.equal(r.models[r.models.length - 1], "gemma-3-27b-it", "Gemma ranked last");
      assert.ok(r.model.startsWith("gemini-2.5"));
      await assert.rejects(detectAi("AQ.wrong-key-0123456789abcdef", { baseURL: base }), /rejected this key/);
    } finally { server.close(); }
  });
});
