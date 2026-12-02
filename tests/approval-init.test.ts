import { PROVIDERS } from "../ai/providers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ActionTracker } from "../modes/agent/ActionTracker";
import { ToolExecutor } from "../modes/agent/tool-executor";
import { defaultAgentConfig } from "../modes/agent/types";
import { groupPending, runApprovalFlow } from "../modes/agent/approval";
import { runInit } from "../cli/init";
import { loadConfig } from "../config";
import { parseDotenv } from "../config/dotenv";
import { CANCEL, quiet, scriptedPrompter, tmpDir, write } from "./helpers";
import { UserCancelledError } from "../tui/prompter";

function staged() {
  const root = tmpDir();
  write(root, "mod.txt", "a\nb\n");
  write(root, "gone.txt", "bye\n");
  const tracker = new ActionTracker("agent");
  const cfg = defaultAgentConfig(root);
  cfg.tools.allowShellExecution = true;
  const ex = new ToolExecutor(tracker, cfg);
  ex.createFolder("newdir");
  ex.createFile("new.txt", "hello\n");
  ex.modifyFile("mod.txt", "a\nB\n");
  ex.deleteFile("gone.txt");
  ex.queueShell("npm test");
  return { root, tracker, ex };
}

const statuses = (t: ActionTracker) =>
  Object.fromEntries(t.getActions().filter((a) => a.type !== "code_analysis").map((a) => [a.type === "shell_command" ? "shell" : a.path, a.status]));

describe("approval flow", () => {
  it("handles empty staging", async () => {
    const t = new ActionTracker();
    const p = scriptedPrompter([]);
    const { result, output } = await quiet(() => runApprovalFlow(t, p));
    assert.equal(result, false);
    assert.match(output, /Nothing to approve/);
    assert.equal(p.asked.length, 0);
  });

  it("groups changes with risk labels", () => {
    const { root, tracker } = staged();
    const g = groupPending(tracker.PendingMutation(), root);
    assert.deepEqual(g.map((x) => `${x.path}:${x.risk}`), ["gone.txt:high", "mod.txt:medium", "new.txt:low", "newdir:low", "shell:high"]);
    assert.ok(g.find((x) => x.path === "mod.txt")!.patch!.includes("+B"));
  });

  it("reject all rejects everything", async () => {
    const { tracker } = staged();
    const { result } = await quiet(() => runApprovalFlow(tracker, scriptedPrompter(["reject_all"])));
    assert.equal(result, false);
    assert.ok(Object.values(statuses(tracker)).every((s) => s === "rejected"));
  });

  it("approve all still demands explicit confirmation for each high-risk item", async () => {
    const { root, tracker } = staged();
    // approve_all → delete (high) yes → shell (high) no → final yes
    const p = scriptedPrompter(["approve_all", true, false, true]);
    const { result, output } = await quiet(() => runApprovalFlow(tracker, p, { root }));
    assert.equal(result, true);
    const highAsks = p.asked.filter((a) => a.kind === "confirm" && /HIGH RISK/.test(a.message));
    assert.equal(highAsks.length, 2);
    assert.match(p.asked.at(-1)!.message, /Apply 4 changes \(skip 1\)\?/);
    assert.deepEqual(statuses(tracker), { newdir: "approved", "new.txt": "approved", "mod.txt": "approved", "gone.txt": "approved", shell: "rejected" });
    assert.match(output, /npm test/);
  });

  it("review one by one with show-diff and a declined final confirmation writes nothing", async () => {
    const { root, tracker } = staged();
    // order: gone.txt, mod.txt, new.txt, newdir, shell
    const p = scriptedPrompter(["review", "approve", "diff", "approve", "reject", "approve", "approve", true, true, false]);
    const { result, output } = await quiet(() => runApprovalFlow(tracker, p, { root }));
    assert.equal(result, false);
    assert.match(output, /will be DELETED/);
    assert.ok(Object.values(statuses(tracker)).every((s) => s === "rejected"));
  });

  it("approving ONE change in review applies only that change", async () => {
    const { root, tracker, ex } = staged();
    // review: gone.txt reject, mod.txt APPROVE, new.txt reject, newdir reject, shell reject → final yes
    const p = scriptedPrompter(["review", "reject", "approve", "reject", "reject", "reject", true]);
    const { result } = await quiet(() => runApprovalFlow(tracker, p, { root }));
    assert.equal(result, true);
    assert.deepEqual(statuses(tracker), { newdir: "rejected", "new.txt": "rejected", "mod.txt": "approved", "gone.txt": "rejected", shell: "rejected" });
    ex.applyApprovedFromTracker();
    assert.equal(fs.readFileSync(path.join(root, "mod.txt"), "utf8"), "a\nB\n");
    assert.equal(fs.existsSync(path.join(root, "new.txt")), false);
    assert.equal(fs.existsSync(path.join(root, "gone.txt")), true);
    assert.equal(fs.existsSync(path.join(root, "newdir")), false);
  });

  it("defaults are safe: per-change prompts start on Reject, final confirm on No", async () => {
    const { root, tracker } = staged();
    const p = scriptedPrompter(["review", "approve", "approve", "approve", "approve", "approve", true, true, true]);
    await quiet(() => runApprovalFlow(tracker, p, { root }));
    const perChange = p.asked.filter((a) => /^\(\d+\/\d+\)/.test(a.message));
    assert.equal(perChange.length, 5);
    assert.ok(perChange.every((a) => a.initialValue === "reject"));
    assert.equal(p.asked.at(-1)!.initialValue, false);
    assert.ok(p.asked.filter((a) => /HIGH RISK/.test(a.message)).every((a) => a.initialValue === false));
  });

  it("repeated instant Enter presses cannot approve anything", async () => {
    const { root, tracker } = staged();
    // Every answer arrives instantly (like a held-down Enter key) and says "approve"/"yes".
    const p = scriptedPrompter([
      "review",
      ...Array(5 * 3).fill("approve"), // 5 changes × 3 ignored instant answers each
    ]);
    const { result, output } = await quiet(() => runApprovalFlow(tracker, p, { root, guardFastAnswers: true }));
    assert.equal(result, false);
    assert.match(output, /Ignored a very fast keypress/);
    assert.ok(Object.values(statuses(tracker)).every((s) => s === "rejected"));
  });

  it("several edits to one file are labelled as combined", () => {
    const root = tmpDir();
    write(root, "a.txt", "1");
    const tracker = new ActionTracker();
    const ex = new ToolExecutor(tracker, defaultAgentConfig(root));
    ex.modifyFile("a.txt", "2");
    ex.modifyFile("a.txt", "3");
    const [g] = groupPending(tracker.PendingMutation(), root);
    assert.match(g!.label, /2 edits combined/);
    assert.ok(g!.patch!.includes("-1") && g!.patch!.includes("+3"));
  });

  it("Ctrl+C during review propagates as UserCancelledError", async () => {
    const { root, tracker } = staged();
    await assert.rejects(quiet(() => runApprovalFlow(tracker, scriptedPrompter(["review", CANCEL]), { root })), UserCancelledError);
  });
});

const fakeDetect = async (key: string) => ({
  provider: PROVIDERS.openrouter, baseURL: PROVIDERS.openrouter.baseURL,
  models: ["qwen/qwen3-coder:free", "openai/gpt-oss-20b:free"], model: "qwen/qwen3-coder:free", key,
});

describe("saarthiclaw init", () => {
  it("writes .env, config, .gitignore and the package script — and is idempotent", async () => {
    const root = tmpDir();
    write(root, "package.json", JSON.stringify({ name: "host", scripts: { test: "x" } }, null, 4) + "\n");
    write(root, ".gitignore", "node_modules\n.env\n");
    const userDir = path.join(root, ".no-user");

    const first = scriptedPrompter([
      "key", // connect with an API key
      "sk-or-v1-firstkey123456", // password: AI key (detected as OpenRouter)
      "openai/gpt-oss-20b:free", // model
      false, // firecrawl?
      true, // telegram?
      "123:telegramtoken", // token
      "987654321", // owner id
      false, // allow shell
      true, // add package script
      true, // write?
    ]);
    const r1 = await quiet(() => runInit({ root, prompter: first, env: {}, userDir, detect: fakeDetect }));
    assert.equal(r1.result.cancelled, false);
    assert.equal(first.remaining(), 0);

    const env = parseDotenv(fs.readFileSync(path.join(root, ".env"), "utf8"));
    assert.equal(env.SAARTHICLAW_API_KEY, "sk-or-v1-firstkey123456");
    assert.equal(env.TELEGRAM_BOT_TOKEN, "123:telegramtoken");
    assert.equal(env.TELEGRAM_OWNER_ID, "987654321");
    const cfgJson = JSON.parse(fs.readFileSync(path.join(root, ".saarthiclaw/config.json"), "utf8"));
    assert.deepEqual(cfgJson, { provider: "openrouter", model: "openai/gpt-oss-20b:free", allowShellExecution: false });
    assert.ok(!JSON.stringify(cfgJson).includes("sk-or"), "no secrets in config.json");
    const pkgRaw = fs.readFileSync(path.join(root, "package.json"), "utf8");
    assert.equal(JSON.parse(pkgRaw).scripts.saarthiclaw, "saarthiclaw wakeup");
    assert.match(pkgRaw, /^ {4}"name"/m, "indentation preserved");

    const loaded = loadConfig({ root, env: {}, userDir });
    assert.equal(loaded.model, "openai/gpt-oss-20b:free");
    assert.equal(loaded.telegramOwnerId, "987654321");

    // Second run: keep key, keep model, keep telegram token, enable shell. No script prompt (already present).
    const second = scriptedPrompter(["key", "keep", "openai/gpt-oss-20b:free", false, true, "keep", "987654321", true, true]);
    const r2 = await quiet(() => runInit({ root, prompter: second, env: {}, userDir, detect: fakeDetect }));
    assert.equal(second.remaining(), 0);
    assert.deepEqual(r2.result.wroteEnvKeys, []);
    assert.match(second.asked[1]!.message, /sk-o…3456/, "current key shown masked");

    const gi = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
    assert.equal(gi.split("\n").filter((l) => l.trim() === ".env").length, 1);
    assert.equal(gi.split("\n").filter((l) => l.trim() === ".saarthiclaw/").length, 1);
    const envAgain = fs.readFileSync(path.join(root, ".env"), "utf8");
    assert.equal(envAgain.match(/SAARTHICLAW_API_KEY/g)!.length, 1);
    assert.equal(loadConfig({ root, env: {}, userDir }).provider, "openrouter");
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, ".saarthiclaw/config.json"), "utf8")).allowShellExecution, true);
  });

  it("declining the final confirmation writes nothing", async () => {
    const root = tmpDir();
    const p = scriptedPrompter(["key", "sk-or-x-123456789", "qwen/qwen3-coder:free", false, false, false, false]);
    const r = await quiet(() => runInit({ root, prompter: p, env: {}, userDir: path.join(root, "u"), detect: fakeDetect }));
    assert.equal(r.result.cancelled, true);
    assert.equal(fs.existsSync(path.join(root, ".env")), false);
    assert.equal(fs.existsSync(path.join(root, ".gitignore")), false);
  });
});
