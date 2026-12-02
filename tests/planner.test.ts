import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generatePlan } from "../modes/plan/planner";
import { REPEAT_NOTE } from "../modes/agent/loop-guards";
import { mapAiError } from "../ai";
import { mockModel, quiet, scriptedPrompter, testSession, textResult, tmpDir, toolCallsResult, write } from "./helpers";

const PLAN_JSON = JSON.stringify({
  researchSummary: "Plain HTML/CSS/JS to-do app storing tasks in localStorage.",
  steps: [
    { title: "Add an AI helper module", description: "Create ai.js that calls an API to suggest tasks.", hints: null, complexity: "medium" },
    { title: "Wire a Suggest button", description: "Add a button in index.html and handler in script.js.", hints: ["reuse addTask()"], complexity: "low" },
  ],
});

function project() {
  const root = tmpDir();
  write(root, "index.html", "<button id=add>Add</button>");
  write(root, "script.js", "function addTask(){ localStorage.setItem('t','x') }");
  write(root, "README.md", "# To-Do List");
  return root;
}

describe("planner (two-phase)", () => {
  it("still produces a plan when the model loops on tools until the step limit", async () => {
    const root = project();
    // Research phase: the model *always* asks to read script.js again (like the bug report).
    // Write phase (no tools offered): returns the JSON plan.
    const model = mockModel([
      async (opts) => ((opts.tools ?? []).length ? toolCallsResult([{ name: "read_file", input: { path: "script.js" } }]) : textResult(PLAN_JSON)),
    ]);
    const session = testSession(root, scriptedPrompter([]), model, { maxSteps: { ask: 20, plan: 5, agent: 40 } });

    const { result: plan } = await quiet(() => generatePlan(session, "how to add AI to this project"));
    assert.equal(plan.steps.length, 2);
    assert.equal(plan.steps[1]!.title, "Wire a Suggest button");
    assert.match(plan.researchSummary!, /localStorage/);

    const calls = model.doGenerateCalls;
    assert.equal(calls.length, 6, "5 research steps + 1 plan-writing call");
    assert.equal(calls[4]!.toolChoice?.type, "none", "tools are switched off on the last research step");
    assert.equal(calls[5]!.tools, undefined, "the plan-writing call offers no tools");

    // Repeated identical reads were short-circuited instead of re-sending the file.
    const secondStepPrompt = JSON.stringify(calls[2]!.prompt);
    assert.ok(secondStepPrompt.includes("REPEAT") || secondStepPrompt.includes("already made this exact call"));
    // The plan writer saw the file contents exactly once in its findings.
    const writerPrompt = JSON.stringify(calls[5]!.prompt);
    assert.equal(writerPrompt.split("localStorage.setItem").length - 1, 1);
    assert.ok(!writerPrompt.includes(REPEAT_NOTE));
  });

  it("uses the research notes when the model stops on its own", async () => {
    const root = project();
    const model = mockModel([
      toolCallsResult([{ name: "list_files", input: { path: "." } }]),
      textResult("Notes: script.js has addTask(); no backend."),
      textResult("```json\n" + PLAN_JSON + "\n```"),
    ]);
    const session = testSession(root, scriptedPrompter([]), model);
    const { result: plan } = await quiet(() => generatePlan(session, "add AI"));
    assert.equal(plan.steps.length, 2);
    assert.match(JSON.stringify(model.doGenerateCalls[2]!.prompt), /no backend/);
  });

  it("retries the plan-writing call once if the JSON is invalid", async () => {
    const root = project();
    const model = mockModel([textResult("notes"), textResult("not json at all"), textResult(PLAN_JSON)]);
    const session = testSession(root, scriptedPrompter([]), model);
    const { result: plan } = await quiet(() => generatePlan(session, "add AI"));
    assert.equal(plan.steps.length, 2);
  });

  it("maps 'no output' errors to a friendly message", () => {
    const e = Object.assign(new Error("No output generated."), { name: "AI_NoOutputGeneratedError" });
    assert.equal(mapAiError(e).kind, "no_output");
    assert.match(mapAiError(e).hint, /stronger model/);
  });
});
