import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runAgentMode, runAgentTask } from "../modes/agent/orchestrator";
import { teamConnect } from "../cli/team";
import { readTeamLink } from "../team/store";
import { readAuditLog } from "../modes/agent/audit";
import { createSession, type Session } from "../modes/session";
import { applyRemoteAction, runTeamSync } from "../team/sync";
import { normalizeServer, readKey, saveKey, sha256Hex, writeTeamLink, credentialsFile } from "../team/store";
import { TeamNetworkError, type Me, type RemoteAction } from "../team/client";
import { mockModel, quiet, scriptedPrompter, testConfig, textResult, tmpDir, toolCallsResult, write } from "./helpers";

const SERVER = "http://dash.test";
const KEY = "sc_m_1a2b3c4d_0123456789abcdef0123456789abcdef";

type Level = Me["permissionLevel"];

/** In-memory stand-in for the dashboard's /api/cli routes. */
function fakeDashboard(level: Level, opts: { projectStatus?: "active" | "paused"; down?: boolean } = {}) {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const actions: RemoteAction[] = [];
  const suggestions: string[] = [];
  let nextId = 1;
  const me = (): Me => ({
    role: level === "admin" ? "admin" : "member",
    name: level === "admin" ? "Hritik" : "Zeeshan",
    memberId: level === "admin" ? null : 7,
    permissionLevel: level,
    project: { id: 1, name: "todo-app", status: opts.projectStatus ?? "active" },
    policy: { allowFileModification: true, allowShellExecution: false },
    myPending: actions.filter((a) => a.status === "pending").length,
    myApproved: actions.filter((a) => a.status === "approved").length,
    unreadMessages: 0,
  });
  const reply = (data: unknown, status = 200) =>
    new Response(JSON.stringify(status < 400 ? { ok: true, data } : { ok: false, error: data }), { status, headers: { "Content-Type": "application/json" } });

  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    if (opts.down) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED", message: "connect ECONNREFUSED" } });
    const u = new URL(url);
    const p = u.pathname.replace(/^\/api\/cli/, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: p, body });
    assert.equal((init?.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
    if (p === "/whoami") return reply(me());
    if (p === "/proposals") {
      const ids = body.items.map((it: any) => {
        const a: RemoteAction = { id: nextId++, type: it.type, path: it.path ?? null, command: it.command ?? null, status: "pending", risk: it.risk, diff: it.diff ?? null, after: it.after ?? null, baseHash: it.baseHash, batchId: body.batchId, reason: body.task, createdAt: new Date().toISOString(), decidedAt: null, decidedBy: null, rejectReason: null, executedAt: null, resultMessage: null };
        actions.push(a);
        return a.id;
      });
      return reply({ ids, status: "pending" }, 201);
    }
    if (p === "/applied") return reply({ ids: body.items.map(() => nextId++) }, 201);
    if (p === "/actions") return reply(actions.map((a) => ({ ...a, after: a.status === "approved" ? a.after : null })));
    const m = /^\/actions\/(\d+)\/result$/.exec(p);
    if (m) {
      const a = actions.find((x) => x.id === Number(m[1]))!;
      a.status = body.ok ? "executed" : "failed";
      a.resultMessage = body.message;
      return reply(a);
    }
    if (p === "/suggestions") {
      suggestions.push(body.message);
      return reply({ id: suggestions.length }, 201);
    }
    return reply({ code: "NOT_FOUND", message: "nope" }, 404);
  };
  const decide = (id: number, status: "approved" | "rejected", reason?: string) => {
    const a = actions.find((x) => x.id === id)!;
    a.status = status;
    a.decidedBy = "Hritik";
    a.decidedAt = new Date().toISOString();
    if (reason) a.rejectReason = reason;
  };
  return { fetchImpl, calls, actions, suggestions, decide };
}

function teamWorkspace(level: Level) {
  const root = tmpDir("sc-team-");
  write(root, "package.json", JSON.stringify({ name: "todo-app", version: "1.0.0" }));
  write(root, "src/app.js", "old app\n");
  const home = path.join(root, ".home");
  const env = { SAARTHICLAW_HOME: home };
  saveKey(SERVER, root, KEY, env);
  writeTeamLink(root, { server: SERVER, role: level === "admin" ? "admin" : "member", connectedAt: new Date().toISOString() });
  return { root, env };
}

function teamSession(root: string, env: NodeJS.ProcessEnv, prompter: ReturnType<typeof scriptedPrompter>, model: ReturnType<typeof mockModel>, dash: ReturnType<typeof fakeDashboard>, fetchImpl = dash.fetchImpl): Session {
  return createSession({ config: testConfig(root), prompter, model: () => model, teamFetch: fetchImpl, env, teamPollMs: 10 });
}

const agentSteps = () => [
  toolCallsResult([
    { name: "modify_file", input: { path: "src/app.js", content: "new app\n" } },
    { name: "create_file", input: { path: "src/health.js", content: "export const ok = true;\n" } },
  ]),
  textResult("Added a health module and updated app.js."),
];

describe("team store", () => {
  it("two folders on one computer keep separate keys (Admin copy and teammate copy)", () => {
    const home = path.join(tmpDir("sc-home-"), "h");
    const env = { SAARTHICLAW_HOME: home };
    const adminRoot = tmpDir("sc-admin-"), friendRoot = tmpDir("sc-friend-");
    saveKey(SERVER, adminRoot, "sc_a_aaaaaaaa_" + "a".repeat(32), env);
    saveKey(SERVER, friendRoot, KEY, env);
    assert.equal(readKey(SERVER, adminRoot, env), "sc_a_aaaaaaaa_" + "a".repeat(32));
    assert.equal(readKey(SERVER, friendRoot, env), KEY);
  });

  it("normalises dashboard addresses and keeps keys outside the project", () => {
    assert.equal(normalizeServer("127.0.0.1:3000/"), "http://127.0.0.1:3000");
    assert.equal(normalizeServer("https://team.example.com/dashboard"), "https://team.example.com");
    assert.throws(() => normalizeServer("ftp://x"));
    const { root, env } = teamWorkspace("needs_approval");
    assert.equal(readKey(SERVER, root, env), KEY);
    assert.ok(!credentialsFile(env).startsWith(path.join(root, ".saarthiclaw")), "key is not in the project state folder");
    assert.equal(readKey(SERVER, root, { ...env, SAARTHICLAW_TEAM_KEY: "sc_a_override" }), "sc_a_override");
    if (process.platform !== "win32") assert.equal(fs.statSync(credentialsFile(env)).mode & 0o777, 0o600);
  });
});

describe("team mode: Needs approval", () => {
  it("agent changes are sent to the Admin with base hashes; nothing is written locally", async () => {
    const { root, env } = teamWorkspace("needs_approval");
    const dash = fakeDashboard("needs_approval");
    const prompter = scriptedPrompter(["all", false]);
    const session = teamSession(root, env, prompter, mockModel(agentSteps()), dash);

    const { result } = await quiet(() => runAgentTask(session, "add a health check", { allowShell: false }));
    assert.equal(result.sent, 2);
    assert.equal(result.approved, false);
    assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), "old app\n", "not written");
    assert.equal(fs.existsSync(path.join(root, "src/health.js")), false, "not written");

    const sent = dash.calls.find((c) => c.path === "/proposals")!.body;
    assert.equal(sent.task, "add a health check");
    const mod = sent.items.find((i: any) => i.path === "src/app.js");
    assert.equal(mod.type, "file_modify");
    assert.equal(mod.after, "new app\n");
    assert.equal(mod.baseHash, sha256Hex("old app\n"));
    assert.match(mod.diff, /\+new app/);
    const create = sent.items.find((i: any) => i.path === "src/health.js");
    assert.equal(create.type, "file_create");
    assert.equal(create.baseHash, null);
    assert.ok(readAuditLog(root).some((e) => e.event === "submitted"), "audit log records the hand-off");
  });

  it("team sync applies approved changes, reports results, shows rejections", async () => {
    const { root, env } = teamWorkspace("needs_approval");
    const dash = fakeDashboard("needs_approval");
    const session = teamSession(root, env, scriptedPrompter(["all", false]), mockModel(agentSteps()), dash);
    await quiet(() => runAgentTask(session, "add a health check", { allowShell: false }));

    const [modId, createId] = dash.actions.map((a) => a.id);
    dash.decide(modId!, "approved");
    dash.decide(createId!, "rejected", "Not needed yet");

    const syncPrompter = scriptedPrompter([true]); // Apply 1 approved change?
    const syncSession = teamSession(root, env, syncPrompter, mockModel([textResult("unused")]), dash);
    const { result: summary, output } = await quiet(() => runTeamSync(syncSession, {}));
    assert.equal(summary.applied, 1);
    assert.equal(summary.rejected, 1);
    assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), "new app\n");
    assert.equal(fs.existsSync(path.join(root, "src/health.js")), false);
    assert.match(output, /Not needed yet/);
    assert.equal(dash.actions.find((a) => a.id === modId)!.status, "executed");

    // A second sync has nothing new and does not repeat the rejection.
    const again = await quiet(() => runTeamSync(teamSession(root, env, scriptedPrompter([]), mockModel([textResult("x")]), dash), {}));
    assert.equal(again.result.rejected, 0);
    assert.match(again.output, /All caught up/);
  });

  it("one command: send, wait here, and apply as soon as the Admin approves", async () => {
    const { root, env } = teamWorkspace("needs_approval");
    const dash = fakeDashboard("needs_approval");
    let polls = 0;
    // The Admin approves everything while the member's terminal is waiting.
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/cli/actions") && ++polls === 2) for (const a of dash.actions) dash.decide(a.id, "approved");
      return dash.fetchImpl(url, init);
    };
    const prompter = scriptedPrompter(["all", true, true]); // send all, wait here, apply now
    const { result, output } = await quiet(() => runAgentTask(teamSession(root, env, prompter, mockModel(agentSteps()), dash, fetchImpl), "add health", { allowShell: false }));
    assert.equal(result.sent, 2);
    assert.equal(result.approved, true);
    assert.match(output, /Waiting for the Admin/);
    assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), "new app\n");
    assert.equal(fs.readFileSync(path.join(root, "src/health.js"), "utf8"), "export const ok = true;\n");
    assert.ok(dash.actions.every((a) => a.status === "executed"));
  });

  it("an approval never overwrites a file that changed in the meantime", async () => {
    const { root, env } = teamWorkspace("needs_approval");
    const dash = fakeDashboard("needs_approval");
    await quiet(() => runAgentTask(teamSession(root, env, scriptedPrompter(["all", false]), mockModel(agentSteps()), dash), "x", { allowShell: false }));
    for (const a of dash.actions) dash.decide(a.id, "approved");
    write(root, "src/app.js", "someone else's newer work\n");

    const { result, output } = await quiet(() => runTeamSync(teamSession(root, env, scriptedPrompter([]), mockModel([textResult("x")]), dash), { yes: true }));
    assert.equal(result.failed, 1);
    assert.equal(result.applied, 1, "the untouched new file is still created");
    assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), "someone else's newer work\n");
    assert.match(output, /NOT applied/);
    assert.equal(dash.actions.find((a) => a.path === "src/app.js")!.status, "failed");
  });

  it("refuses to start (before any AI call) when the project is paused or the dashboard is down", async () => {
    let calls = 0;
    const model = mockModel([async () => { calls++; return textResult("x"); }]);
    const paused = teamWorkspace("needs_approval");
    await assert.rejects(
      quiet(() => runAgentTask(teamSession(paused.root, paused.env, scriptedPrompter([]), model, fakeDashboard("needs_approval", { projectStatus: "paused" })), "x", { allowShell: false })),
      /paused/,
    );
    const down = teamWorkspace("needs_approval");
    await assert.rejects(
      quiet(() => runAgentTask(teamSession(down.root, down.env, scriptedPrompter([]), model, fakeDashboard("needs_approval", { down: true })), "x", { allowShell: false })),
      TeamNetworkError,
    );
    assert.equal(calls, 0, "no tokens spent");
  });
});

describe("team connect", () => {
  it("asks before switching a folder to a different person (wrong key pasted)", async () => {
    const { root, env } = teamWorkspace("admin");
    writeTeamLink(root, { server: SERVER, name: "Hritik", role: "admin", permissionLevel: "admin", connectedAt: new Date().toISOString() });
    const dash = fakeDashboard("needs_approval"); // the pasted key belongs to Zeeshan
    const keyEnv = { ...env, SAARTHICLAW_TEAM_KEY: KEY };
    const { output } = await quiet(() => teamConnect(teamSession(root, keyEnv, scriptedPrompter([false]), mockModel([textResult("x")]), dash), SERVER));
    assert.match(output, /Nothing changed/);
    assert.equal(readTeamLink(root, env)!.name, "Hritik");

    await quiet(() => teamConnect(teamSession(root, keyEnv, scriptedPrompter([true]), mockModel([textResult("x")]), dash), SERVER));
    assert.equal(readTeamLink(root, env)!.name, "Zeeshan");
  });

  it("a copied project folder (link but no key of its own) connects without the switch question", async () => {
    const root = tmpDir("sc-copy-");
    const env = { SAARTHICLAW_HOME: path.join(root, ".home") };
    writeTeamLink(root, { server: SERVER, name: "Hritik", role: "admin", permissionLevel: "admin", connectedAt: new Date().toISOString() });
    const dash = fakeDashboard("needs_approval");
    await quiet(() => teamConnect(teamSession(root, { ...env, SAARTHICLAW_TEAM_KEY: KEY }, scriptedPrompter([]), mockModel([textResult("x")]), dash), SERVER));
    assert.equal(readTeamLink(root, env)!.name, "Zeeshan");
  });
});

describe("team mode: Trusted, Admin, Suggest only", () => {
  it("Trusted members approve locally and the result is logged on the dashboard", async () => {
    const { root, env } = teamWorkspace("trusted");
    const dash = fakeDashboard("trusted");
    const prompter = scriptedPrompter(["approve_all", true]);
    const { result } = await quiet(() => runAgentTask(teamSession(root, env, prompter, mockModel(agentSteps()), dash), "add health", { allowShell: false }));
    assert.equal(result.approved, true);
    assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), "new app\n");
    const logged = dash.calls.find((c) => c.path === "/applied")!.body;
    assert.equal(logged.items.length, 2);
    assert.ok(logged.items.every((i: any) => i.ok === true && i.after === undefined), "results only, no file content");
    assert.equal(dash.calls.some((c) => c.path === "/proposals"), false);
  });

  it("the Admin keeps working when the dashboard is down", async () => {
    const { root, env } = teamWorkspace("admin");
    const dash = fakeDashboard("admin", { down: true });
    const { result, output } = await quiet(() => runAgentTask(teamSession(root, env, scriptedPrompter(["approve_all", true]), mockModel(agentSteps()), dash), "x", { allowShell: false }));
    assert.equal(result.approved, true);
    assert.match(output, /unreachable/);
  });

  it("Suggest-only members are offered to send a suggestion; the agent never runs", async () => {
    const { root, env } = teamWorkspace("suggest_only");
    const dash = fakeDashboard("suggest_only");
    let calls = 0;
    const model = mockModel([async () => { calls++; return textResult("x"); }]);
    await quiet(() => runAgentMode(teamSession(root, env, scriptedPrompter([true]), model, dash), "please add a dark mode toggle"));
    assert.equal(calls, 0);
    assert.deepEqual(dash.suggestions, ["please add a dark mode toggle"]);
    assert.equal(fs.readFileSync(path.join(root, "src/app.js"), "utf8"), "old app\n");
  });
});

describe("applying a dashboard decision", () => {
  const base = { status: "approved", risk: "low", diff: null, batchId: null, reason: null, createdAt: "", decidedAt: null, decidedBy: null, rejectReason: null, executedAt: null, resultMessage: null, command: null } as const;
  it("refuses paths outside the project and secret files", () => {
    const root = tmpDir("sc-apply-");
    const escape = applyRemoteAction(root, { ...base, id: 1, type: "file_create", path: "../evil.txt", after: "x", baseHash: null }, { runShell: false });
    assert.equal(escape.ok, false);
    assert.equal(fs.existsSync(path.join(root, "..", "evil.txt")), false);
    const secret = applyRemoteAction(root, { ...base, id: 2, type: "file_create", path: ".env", after: "X=1", baseHash: null }, { runShell: false });
    assert.equal(secret.ok, false);
    assert.equal(fs.existsSync(path.join(root, ".env")), false);
  });
  it("is idempotent and leaves shell commands for later unless allowed", () => {
    const root = tmpDir("sc-apply-");
    const a = { ...base, id: 3, type: "file_create" as const, path: "a.txt", after: "hi\n", baseHash: null };
    assert.equal(applyRemoteAction(root, a, { runShell: false }).ok, true);
    assert.equal(applyRemoteAction(root, a, { runShell: false }).message, "Already up to date");
    const sh = applyRemoteAction(root, { ...base, id: 4, type: "shell_command", path: null, command: "node -e \"1\"", after: null, baseHash: null }, { runShell: false });
    assert.equal(sh.skipped, true);
  });
});
