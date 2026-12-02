import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { runAgentTask } from "../modes/agent/orchestrator";
import { runAskOnce } from "../modes/ask/orchestrator";
import { parseRefined, withRefinedTask } from "../modes/agent/refine";
import { agentCalls, mockModel, quiet, scriptedPrompter, testSession, textResult, tmpDir, write } from "./helpers";

function workspace() {
  const root = path.join(tmpDir("sc-refine-"), "ws");
  fs.mkdirSync(root);
  write(root, "index.html", "<h1>Todo</h1>\n");
  write(root, "about.html", "<p>About</p>\n");
  return root;
}

const REFINED = "- Create a separate login.html page with a login form.\n- Add a \"Login\" link to index.html; keep the existing landing content.";

describe("Agent mode: internal prompt engineering", () => {
  it("refines the request with the project brief; the agent gets the user's words first plus the detail; nothing is printed", async () => {
    const root = workspace();
    const refineCalls: LanguageModelV3CallOptions[] = [];
    const model = mockModel([textResult("Nothing to do.")], { refine: REFINED, refineCalls });
    const session = testSession(root, scriptedPrompter([]), model);
    const { output } = await quiet(() => runAgentTask(session, "add a login system in this", { allowShell: false }));
    assert.equal(refineCalls.length, 1);
    assert.match(JSON.stringify(refineCalls[0]!.prompt), /index\.html/, "refiner sees the file tree");
    assert.equal(refineCalls[0]!.tools?.length ?? 0, 0, "refiner has no tools");
    const sent = JSON.stringify(agentCalls(model)[0]!.prompt.at(-1));
    assert.ok(sent.indexOf("add a login system in this") < sent.indexOf("separate login.html"), "user's words first");
    assert.ok(!output.includes("separate login.html"), "the refined prompt is not shown");
  });

  it("KEEP or a failing refiner keeps the original request", async () => {
    for (const refine of ["KEEP", new Error("rate limited")]) {
      const root = workspace();
      const model = mockModel([textResult("Nothing to do.")], { refine });
      const session = testSession(root, scriptedPrompter([]), model);
      await quiet(() => runAgentTask(session, "make the title blue", { allowShell: false }));
      const sent = JSON.stringify(agentCalls(model)[0]!.prompt.at(-1));
      assert.ok(sent.includes("make the title blue"));
      assert.ok(!sent.includes("Detailed task"), `no extra task for ${String(refine)}`);
    }
  });

  it("Ask mode does not refine", async () => {
    const root = workspace();
    const refineCalls: LanguageModelV3CallOptions[] = [];
    const model = mockModel([textResult("It is a todo page.")], { refine: REFINED, refineCalls });
    const session = testSession(root, scriptedPrompter([]), model);
    await quiet(() => runAskOnce(session, "what is this?"));
    assert.equal(refineCalls.length, 0);
  });

  it("parses the refiner's answer", () => {
    assert.equal(parseRefined("KEEP"), null);
    assert.equal(parseRefined(" keep. "), null);
    assert.equal(parseRefined(""), null);
    assert.equal(parseRefined(REFINED), REFINED);
    assert.equal(withRefinedTask("x", null), "x");
    assert.match(withRefinedTask("x", "detail detail detail"), /^x\n\n---\nDetailed task[^\n]*\ndetail/);
  });
});
