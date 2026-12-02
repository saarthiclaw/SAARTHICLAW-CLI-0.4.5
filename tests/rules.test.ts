import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { createSession } from "../modes/session";
import { runAgentTask } from "../modes/agent/orchestrator";
import { askQuestion } from "../modes/ask/orchestrator";
import { mergeRules, readLocalRules, rulesBlock } from "../context/rules";
import { saveKey, writeTeamLink } from "../team/store";
import { agentCalls, mockModel, quiet, scriptedPrompter, testConfig, testSession, textResult, tmpDir, write } from "./helpers";

const SERVER = "http://dash.test";
const KEY = "sc_m_rulesTestKey123";

function project() {
  const root = tmpDir("sc-rules-");
  write(root, "package.json", JSON.stringify({ name: "rules-app", version: "1.0.0" }));
  write(root, "index.html", "<h1>x</h1>\n");
  return root;
}
const system = (c: LanguageModelV3CallOptions) => JSON.stringify(c.prompt[0]);

describe("Project rules", () => {
  it("reads .saarthiclaw/rules.md (bullets, numbers, headings and comments handled) and merges without duplicates", () => {
    const root = project();
    write(root, ".saarthiclaw/rules.md", "# Our rules\n<!-- one per line -->\n- Use Bootstrap classes\n* Never inline CSS\n3. Add alt text to images\n\n");
    assert.deepEqual(readLocalRules(root), ["Use Bootstrap classes", "Never inline CSS", "Add alt text to images"]);
    assert.deepEqual(readLocalRules(tmpDir("sc-none-")), []);
    assert.deepEqual(mergeRules(["Never inline CSS!", "Team rule"], ["never inline css", "Local rule"]), ["Never inline CSS!", "Team rule", "Local rule"]);
    assert.equal(rulesBlock([]), "");
    assert.match(rulesBlock(["A rule"]), /# Project rules[^\n]*\n1\. A rule/);
  });

  it("local rules go into Agent instructions and the refiner", async () => {
    const root = project();
    write(root, ".saarthiclaw/rules.md", "- Write all UI text in Hindi\n");
    const refineCalls: LanguageModelV3CallOptions[] = [];
    const model = mockModel([textResult("Nothing to do.")], { refineCalls });
    await quiet(() => runAgentTask(testSession(root, scriptedPrompter([]), model), "add a footer", { allowShell: false }));
    assert.match(system(agentCalls(model)[0]!), /Project rules[^"]*1\. Write all UI text in Hindi/);
    assert.match(JSON.stringify(refineCalls[0]!.prompt), /Write all UI text in Hindi/);
  });

  it("team rules come from the dashboard (whoami) and are used in Ask mode too", async () => {
    const root = project();
    write(root, ".saarthiclaw/rules.md", "- Local rule from the folder\n");
    const env = { SAARTHICLAW_HOME: path.join(root, ".home") };
    saveKey(SERVER, root, KEY, env);
    writeTeamLink(root, { server: SERVER, role: "member", connectedAt: new Date().toISOString() });
    const teamFetch = async (url: string) => {
      assert.ok(url.endsWith("/api/cli/whoami"));
      return new Response(JSON.stringify({ ok: true, data: { role: "member", name: "K", memberId: 7, permissionLevel: "needs_approval", project: { id: 1, name: "rules-app", status: "active" }, policy: { allowFileModification: true, allowShellExecution: false }, rules: ["Do not use inline CSS; put styles in style.css."], myPending: 0, myApproved: 0, unreadMessages: 0 } }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const model = mockModel([textResult("An index page.")]);
    const session = createSession({ config: testConfig(root), prompter: scriptedPrompter([]), model: () => model, teamFetch, env });
    await quiet(() => askQuestion(session, "what is this?"));
    const sys = system(agentCalls(model)[0]!);
    assert.match(sys, /1\. Do not use inline CSS; put styles in style\.css\.\\n2\. Local rule from the folder/);
  });

  it("an unreachable dashboard does not break Ask mode", async () => {
    const root = project();
    const env = { SAARTHICLAW_HOME: path.join(root, ".home") };
    saveKey(SERVER, root, KEY, env);
    writeTeamLink(root, { server: SERVER, role: "member", connectedAt: new Date().toISOString() });
    const teamFetch = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
    const model = mockModel([textResult("An index page.")]);
    const session = createSession({ config: testConfig(root), prompter: scriptedPrompter([]), model: () => model, teamFetch, env });
    const answer = await quiet(() => askQuestion(session, "what is this?"));
    assert.match(String(answer.result), /An index page/);
  });
});
