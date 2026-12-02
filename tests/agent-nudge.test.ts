import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { onlyDescribedTheChange, runAgentTask } from "../modes/agent/orchestrator";
import { buildInstructions } from "../context/instructions";
import { mockModel, quiet, scriptedPrompter, testSession, textResult, tmpDir, toolCallsResult } from "./helpers";

const ASKED = [
  "Here's a simple implementation of bubble sort in C that I can add:",
  "",
  "    #include <stdio.h>",
  "    int main() { return 0; }",
  "",
  "Would you like me to create the file now?",
].join("\n");

describe("agent: acts instead of asking", () => {
  it("detects replies that only describe or paste the change", () => {
    assert.equal(onlyDescribedTheChange(ASKED), true);
    assert.equal(onlyDescribedTheChange("Shall I add it to src/app.js?"), true);
    assert.equal(onlyDescribedTheChange("```c\nint main(){}\n```"), true);
    assert.equal(onlyDescribedTheChange("This project is a todo list app built with plain JS."), false);
    assert.equal(onlyDescribedTheChange("I am a coding assistant. Feel free to let me know, and I can assist you further!"), false);
    assert.equal(onlyDescribedTheChange(""), false);
  });

  it("when the model asks 'create the file now?', the agent tells it to go ahead once and the file is staged", async () => {
    const root = tmpDir("sc-nudge-");
    let calls = 0;
    const model = mockModel([
      async () => { calls++; return textResult(ASKED); },
      async (opts: any) => {
        calls++;
        const last = JSON.stringify(opts.prompt.at(-1));
        assert.match(last, /go ahead/i, "the follow-up tells the model to stage it");
        return toolCallsResult([{ name: "create_file", input: { path: "bubblesort.c", content: "#include <stdio.h>\nint main() { return 0; }\n" } }]);
      },
      async () => { calls++; return textResult("Created bubblesort.c with a bubble sort program."); },
    ]);
    const session = testSession(root, scriptedPrompter(["approve_all", true]), model);
    const { result, output } = await quiet(() => runAgentTask(session, "add a file which has a bubble sort program in c", { allowShell: false }));
    assert.equal(result.approved, true);
    assert.match(output, /described the change instead of staging it/);
    assert.equal(fs.readFileSync(path.join(root, "bubblesort.c"), "utf8"), "#include <stdio.h>\nint main() { return 0; }\n");
    assert.equal(calls, 3);
  });

  it("a plain question is answered without a nudge", async () => {
    const root = tmpDir("sc-nudge-");
    let calls = 0;
    const model = mockModel([async () => { calls++; return textResult("This is a todo app; script.js handles adding tasks."); }]);
    const { result } = await quiet(() => runAgentTask(testSession(root, scriptedPrompter([]), model), "what does this project do", { allowShell: false }));
    assert.equal(result.approved, false);
    assert.equal(calls, 1);
  });

  it("the instructions tell the model not to ask permission or paste code", () => {
    const text = buildInstructions({ mode: "agent", root: "/x", brief: "", hasWeb: false, allowShell: false });
    assert.match(text, /Do NOT ask for permission/);
    assert.match(text, /Never paste the code into your reply/);
  });
});
