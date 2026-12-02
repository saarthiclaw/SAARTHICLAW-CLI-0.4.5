import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { generateText } from "ai";
import { createSession, hasAiAccess } from "../modes/session";
import { saveKey, teamAiFor, writeTeamLink } from "../team/store";
import { scriptedPrompter, testConfig, tmpDir } from "./helpers";

const KEY = "sc_m_1a2b3c4d_0123456789abcdef0123456789abcdef";

describe("Team AI (the Admin's key, through the dashboard)", () => {
  it("uses the dashboard as the AI endpoint with only the team access key; no AI key on this computer", async () => {
    const seen: Array<{ url?: string; auth?: string }> = [];
    const dash = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ url: req.url, auth: req.headers.authorization });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "gen-1", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "openai/gpt-oss-20b:free",
          choices: [{ index: 0, message: { role: "assistant", content: "hello from the team AI" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
        }));
      });
    });
    await new Promise<void>((r) => dash.listen(0, "127.0.0.1", () => r()));
    const server = `http://127.0.0.1:${(dash.address() as { port: number }).port}`;
    try {
      const root = tmpDir("sc-teamai-");
      const env = { SAARTHICLAW_HOME: path.join(root, ".home") };
      saveKey(server, root, KEY, env);
      writeTeamLink(root, { server, name: "Kushant", role: "member", teamAi: true, connectedAt: new Date().toISOString() });

      const config = { ...testConfig(root), openrouterApiKey: undefined };
      const session = createSession({ config, prompter: scriptedPrompter([]), env });
      assert.equal(hasAiAccess(session), true, "AI is available without a local key");

      const { text } = await generateText({ model: session.model(), prompt: "hi" });
      assert.equal(text, "hello from the team AI");
      assert.equal(seen[0]!.url, "/api/cli/ai/chat/completions");
      assert.equal(seen[0]!.auth, `Bearer ${KEY}`, "only the team access key is sent");

      assert.equal(teamAiFor(root, { ...env, SAARTHICLAW_OWN_AI_KEY: "1" }), undefined, "can be switched off");
    } finally {
      dash.close();
    }
  });

  it("without Team AI and without a local key there is no AI access", () => {
    const root = tmpDir("sc-teamai-");
    const env = { SAARTHICLAW_HOME: path.join(root, ".home") };
    writeTeamLink(root, { server: "http://x.test", name: "K", role: "member", teamAi: false, connectedAt: new Date().toISOString() });
    const session = createSession({ config: { ...testConfig(root), openrouterApiKey: undefined }, prompter: scriptedPrompter([]), env });
    assert.equal(hasAiAccess(session), false);
  });
});
