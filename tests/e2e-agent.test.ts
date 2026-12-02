import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runAgentTask } from "../modes/agent/orchestrator";
import { runAskOnce } from "../modes/ask/orchestrator";
import { readAuditLog } from "../modes/agent/audit";
import { abortActiveRun, RunCancelledError } from "../tui/signals";
import { agentCalls, mockModel, quiet, scriptedPrompter, testSession, textResult, tmpDir, toolCallsResult, write } from "./helpers";

function workspace() {
  const parent = tmpDir("sc-e2e-");
  const root = path.join(parent, "ws");
  fs.mkdirSync(root);
  write(root, "package.json", JSON.stringify({ name: "e2e-app", version: "1.0.0" }));
  write(root, "a.txt", "original a\n");
  write(root, "b.txt", "delete me\n");
  write(root, ".env", "OPENROUTER_API_KEY=sk-or-REALSECRET\n");
  return { parent, root };
}

describe("end-to-end agent flow (mocked model)", () => {
  it("stages create+modify+delete+shell, applies only what was approved", async () => {
    const { parent, root } = workspace();
    const model = mockModel([
      toolCallsResult([
        { name: "read_file", input: { path: "a.txt" } },
        { name: "read_file", input: { path: ".env" } },
        { name: "create_file", input: { path: "new.txt", content: "brand new\n" } },
        { name: "modify_file", input: { path: "a.txt", content: "changed a\n" } },
        { name: "delete_file", input: { path: "b.txt" } },
        { name: "execute_shell", input: { command: `node -e "require('fs').writeFileSync('shell-out.txt','x')"` } },
        { name: "create_file", input: { path: "../escape.txt", content: "nope" } },
      ]),
      textResult("I staged four changes."),
    ]);

    // Groups (sorted): a.txt, b.txt, new.txt, shell
    const prompter = scriptedPrompter([
      "review",
      "approve", // a.txt (modify)
      "approve", // b.txt (delete, high)
      "reject", //  new.txt
      "approve", // shell (high)
      true, //      HIGH RISK confirm: delete b.txt → yes
      false, //     HIGH RISK confirm: shell → no
      true, //      Apply 2 changes?
    ]);
    const session = testSession(root, prompter, model);
    const { result, output } = await quiet(() => runAgentTask(session, "do the thing", { allowShell: true }));

    assert.equal(prompter.remaining(), 0);
    assert.equal(result.approved, true);
    assert.deepEqual(result.result!.errors, []);
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "changed a\n");
    assert.equal(fs.existsSync(path.join(root, "b.txt")), false);
    assert.equal(fs.existsSync(path.join(root, "new.txt")), false, "rejected create not written");
    assert.equal(fs.existsSync(path.join(root, "shell-out.txt")), false, "declined high-risk shell not run");
    assert.equal(fs.existsSync(path.join(parent, "escape.txt")), false, "nothing outside the workspace");
    assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), "OPENROUTER_API_KEY=sk-or-REALSECRET\n");

    const highAsks = prompter.asked.filter((a) => /HIGH RISK/.test(a.message));
    assert.equal(highAsks.length, 2);
    assert.match(prompter.asked.at(-1)!.message, /Apply 2 changes/);

    // The model never saw the secret, and the escape attempt was refused.
    const toolResults = JSON.stringify(agentCalls(model)[1]!.prompt);
    assert.ok(!toolResults.includes("REALSECRET"));
    assert.match(toolResults, /secret\/credential files is blocked/);
    assert.match(toolResults, /escapes workspace/);
    assert.match(output, /Applied 2 changes/);

    // Instructions carried the persona + project brief.
    const system = JSON.stringify(agentCalls(model)[0]!.prompt[0]);
    assert.match(system, /You are SaarthiClaw/);
    assert.match(system, /e2e-app@1\.0\.0/);

    const audit = readAuditLog(root).map((e) => `${e.event}:${e.type}:${e.path}:${e.risk}`);
    assert.deepEqual(audit, [
      "staged:file_create:new.txt:low",
      "staged:file_modify:a.txt:medium",
      "staged:file_delete:b.txt:high",
      "staged:shell_command:shell:high",
      "approved:file_modify:a.txt:medium",
      "approved:file_delete:b.txt:high",
      "rejected:file_create:new.txt:low",
      "rejected:shell_command:shell:high",
      "applied:file_modify:a.txt:medium",
      "applied:file_delete:b.txt:high",
    ]);
  });

  it("without --allow-shell the shell tool is not offered at all", async () => {
    const { root } = workspace();
    const model = mockModel([textResult("Nothing to do.")]);
    const session = testSession(root, scriptedPrompter([]), model);
    const { result, output } = await quiet(() => runAgentTask(session, "anything", { allowShell: false }));
    assert.equal(result.approved, false);
    const toolNames = (agentCalls(model)[0]!.tools ?? []).map((t) => t.name);
    assert.ok(toolNames.includes("create_file"));
    assert.ok(!toolNames.includes("execute_shell"));
    assert.match(output, /Nothing to approve/);
  });

  it("Ctrl+C mid-run cancels cleanly: staging cleared, nothing written", async () => {
    const { root } = workspace();
    let calls = 0;
    const model = mockModel([
      toolCallsResult([{ name: "create_file", input: { path: "half.txt", content: "partial" } }]),
      async (opts) => {
        calls++;
        setTimeout(() => abortActiveRun(), 20);
        return new Promise((_resolve, reject) => {
          opts.abortSignal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        });
      },
    ]);
    const session = testSession(root, scriptedPrompter([]), model);
    await assert.rejects(quiet(() => runAgentTask(session, "start then cancel", { allowShell: false })), RunCancelledError);
    assert.equal(calls, 1);
    assert.equal(fs.existsSync(path.join(root, "half.txt")), false);
    const audit = readAuditLog(root).map((e) => `${e.event}:${e.path}:${e.reason ?? ""}`);
    assert.deepEqual(audit, ["staged:half.txt:", "rejected:half.txt:cancelled"]);
  });

  it("non-interactive ask prints the answer and never prompts", async () => {
    const { root } = workspace();
    const model = mockModel([toolCallsResult([{ name: "read_file", input: { path: "a.txt" } }]), textResult("The file says **original a**.")]);
    const prompter = scriptedPrompter([]);
    const session = testSession(root, prompter, model);
    const { output } = await quiet(() => runAskOnce(session, "what is in a.txt?"));
    assert.match(output, /original a/);
    assert.equal(prompter.asked.length, 0);
    const toolNames = (agentCalls(model)[0]!.tools ?? []).map((t) => t.name);
    assert.ok(!toolNames.includes("create_file") && !toolNames.includes("execute_shell"), "Ask is read-only");
    assert.ok(!toolNames.includes("web_search"), "no web tools without FIRECRAWL_API_KEY");
  });
});
