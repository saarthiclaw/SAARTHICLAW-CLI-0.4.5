import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ActionTracker } from "../modes/agent/ActionTracker";
import { ToolExecutor, clipOutput } from "../modes/agent/tool-executor";
import { defaultAgentConfig, type AgentConfig } from "../modes/agent/types";
import { tmpDir, write } from "./helpers";

function setup(tools: Partial<AgentConfig["tools"]> = {}, extra: Partial<AgentConfig> = {}) {
  const root = tmpDir();
  const tracker = new ActionTracker("test");
  const config: AgentConfig = { ...defaultAgentConfig(root), ...extra, tools: { ...defaultAgentConfig(root).tools, ...tools } };
  const executor = new ToolExecutor(tracker, config);
  return { root, tracker, executor };
}

function approveAll(tracker: ActionTracker) {
  for (const a of tracker.PendingMutation()) tracker.updateStatus(a.id, "approved", true);
}

describe("ToolExecutor staging", () => {
  it("defaults: shell is OFF", () => {
    assert.equal(defaultAgentConfig().tools.allowShellExecution, false);
    const { executor } = setup();
    assert.throws(() => executor.queueShell("echo hi"), /disabled/);
  });

  it("stages create/modify/delete/folder without touching disk", () => {
    const { root, tracker, executor } = setup();
    write(root, "a.txt", "old");
    write(root, "b.txt", "bye");

    executor.createFile("new/c.txt", "hello");
    executor.modifyFile("a.txt", "new");
    executor.deleteFile("b.txt");
    executor.createFolder("empty-dir");

    assert.equal(fs.existsSync(path.join(root, "new/c.txt")), false);
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "old");
    assert.equal(fs.existsSync(path.join(root, "b.txt")), true);
    assert.equal(fs.existsSync(path.join(root, "empty-dir")), false);
    assert.equal(tracker.PendingMutation().length, 4);

    // overlay is visible to reads
    assert.equal(executor.readFile("a.txt"), "new");
    assert.equal(executor.readFile("new/c.txt"), "hello");
    assert.throws(() => executor.readFile("b.txt"), /staged for deletion/);
  });

  it("applies only approved actions", () => {
    const { root, tracker, executor } = setup();
    write(root, "a.txt", "old");
    write(root, "b.txt", "bye");
    executor.createFile("c.txt", "hello");
    executor.modifyFile("a.txt", "new");
    executor.deleteFile("b.txt");
    executor.createFolder("dir/sub");

    const [create, modify, del, folder] = tracker.PendingMutation();
    tracker.updateStatus(create!.id, "approved", true);
    tracker.updateStatus(modify!.id, "rejected", false);
    tracker.updateStatus(del!.id, "approved", true);
    tracker.updateStatus(folder!.id, "approved", true);

    const res = executor.applyApprovedFromTracker();
    assert.deepEqual(res.errors, []);
    assert.equal(res.applied, 3);
    assert.equal(fs.readFileSync(path.join(root, "c.txt"), "utf8"), "hello");
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "old");
    assert.equal(fs.existsSync(path.join(root, "b.txt")), false);
    assert.ok(fs.statSync(path.join(root, "dir/sub")).isDirectory());
    assert.equal(tracker.getActions().filter((a) => a.status === "applied").length, 3);
  });

  it("rolls back every file change when one operation fails", () => {
    const { root, tracker, executor } = setup();
    write(root, "a.txt", "original");
    executor.modifyFile("a.txt", "changed");
    executor.createFile("first.txt", "1");
    executor.createFile("blocker/inner.txt", "2");
    // After staging, something else creates a *file* named "blocker" → mkdir fails on apply.
    write(root, "blocker", "i am a file");
    approveAll(tracker);

    const res = executor.applyApprovedFromTracker();
    assert.equal(res.rolledBack, true);
    assert.equal(res.applied, 0);
    assert.match(res.errors[0]!, /rolled back/);
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "original");
    assert.equal(fs.existsSync(path.join(root, "first.txt")), false);
    assert.equal(fs.readFileSync(path.join(root, "blocker"), "utf8"), "i am a file");
    assert.ok(tracker.getActions().filter((a) => a.type !== "code_analysis").every((a) => a.status === "failed"));
  });

  it("blocks secrets, excluded folders and workspace escapes", () => {
    const { root, executor } = setup();
    write(root, ".env", "OPENROUTER_API_KEY=sk-or-secret");
    write(root, "node_modules/x/index.js", "x");
    write(root, "keys/server.pem", "-----BEGIN-----");
    assert.throws(() => executor.readFile(".env"), /secret/);
    assert.throws(() => executor.readFile("keys/server.pem"), /secret/);
    assert.throws(() => executor.modifyFile(".env", "x"), /secret/);
    assert.throws(() => executor.createFile(".env.local", "x"), /secret/);
    assert.throws(() => executor.createFile(".saarthiclaw/config.json", "{}"), /secret/);
    assert.throws(() => executor.readFile("node_modules/x/index.js"), /excluded/);
    assert.throws(() => executor.createFile("../escape.txt", "x"), /escapes workspace/);
    const listing = executor.listFiles(".", true);
    assert.ok(!listing.includes(".env"));
    assert.ok(!listing.includes("node_modules"));
    assert.ok(!executor.searchFiles(".", "*", "OPENROUTER").includes(".env"));
  });

  it("enforces read size limits and clips tool output", () => {
    const { root, executor } = setup({}, { maxFileSizeToRead: 2048, maxToolOutputChars: 500 });
    write(root, "big.txt", "x".repeat(4096));
    write(root, "medium.txt", "y".repeat(1500));
    assert.throws(() => executor.readFile("big.txt"), /too large/);
    const out = executor.readFile("medium.txt");
    assert.ok(out.length < 600);
    assert.match(out, /truncated/);
    assert.equal(clipOutput("abc", 10), "abc");
  });

  it("runs approved shell commands in the workspace when enabled", () => {
    const { root, tracker, executor } = setup({ allowShellExecution: true });
    executor.queueShell(`node -e "require('fs').writeFileSync('shell-out.txt','ran')"`);
    executor.queueShell(`node -e "process.exit(3)"`);
    approveAll(tracker);
    const res = executor.applyApprovedFromTracker();
    assert.equal(fs.readFileSync(path.join(root, "shell-out.txt"), "utf8"), "ran");
    assert.equal(res.shell.length, 2);
    assert.equal(res.shell[0]!.ok, true);
    assert.equal(res.shell[1]!.ok, false);
    assert.equal(res.shell[1]!.exitCode, 3);
    assert.equal(res.errors.length, 1);
  });

  it("clearStaging forgets the overlay", () => {
    const { root, executor } = setup();
    write(root, "a.txt", "disk");
    executor.modifyFile("a.txt", "staged");
    executor.clearStaging();
    assert.equal(executor.readFile("a.txt"), "disk");
  });
});
