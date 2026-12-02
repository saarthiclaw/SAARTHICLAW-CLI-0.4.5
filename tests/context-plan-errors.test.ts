import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { APICallError, RetryError } from "ai";
import { buildProjectBrief } from "../context/project-context";
import { buildInstructions } from "../context/instructions";
import { filterSelectedSteps, planToMarkdown, selectSteps } from "../modes/plan/selection";
import { toPlan } from "../modes/plan/planner";
import { mapAiError, MissingApiKeyError } from "../ai";
import { scriptedPrompter, tmpDir, write } from "./helpers";

describe("project context builder", () => {
  it("summarises package.json, stack, tree and README within budgets", () => {
    const root = tmpDir();
    write(root, "package.json", JSON.stringify({ name: "demo-app", version: "2.0.0", scripts: { test: "vitest", build: "tsc" }, dependencies: { react: "^19", express: "^5" }, devDependencies: { typescript: "^5" } }));
    write(root, "README.md", "# Demo\n" + "lorem ipsum ".repeat(500));
    write(root, ".env", "OPENROUTER_API_KEY=sk-or-SUPERSECRET");
    write(root, ".env.local", "X=1");
    write(root, "id_rsa", "PRIVATE");
    write(root, "src/app.ts", "x");
    write(root, "node_modules/react/index.js", "x");
    write(root, ".git/HEAD", "x");
    write(root, "package-lock.json", "{}");
    for (let i = 0; i < 200; i++) write(root, `many/file-${i}.ts`, "x");

    const brief = buildProjectBrief(root, { maxReadmeChars: 300, maxTreeLines: 40, maxTreeDepth: 2, maxBriefChars: 4000 });
    assert.ok(brief.includes("demo-app@2.0.0"));
    assert.ok(brief.includes("React") && brief.includes("Express") && brief.includes("TypeScript"));
    assert.ok(brief.includes("Lockfile: package-lock.json"));
    assert.ok(brief.includes("Test script: yes"));
    assert.ok(brief.includes("src/"));
    assert.match(brief, /… \d+ more/, "huge folders are capped per directory");
    assert.ok(!brief.includes("SUPERSECRET"));
    assert.ok(!/^\s*\.env/m.test(brief), "no .env in tree");
    assert.ok(!brief.includes("id_rsa"));
    assert.ok(!brief.includes("node_modules/"));
    assert.ok(!brief.includes(".git/"));
    assert.ok(brief.length <= 4000 + 40);
    const readme = brief.split("## README (excerpt)")[1]!;
    assert.ok(readme.length < 320);
  });

  it("works without package.json and injects rules into instructions", () => {
    const root = tmpDir();
    const brief = buildProjectBrief(root);
    assert.match(brief, /No package.json/);
    const ins = buildInstructions({ mode: "agent", root, brief, hasWeb: false, allowShell: false });
    assert.match(ins, /You are SaarthiClaw/);
    assert.match(ins, /STAGED/);
    assert.match(ins, /Shell commands are DISABLED/);
    assert.match(ins, /Never read, print, create or modify secrets/);
    assert.ok(ins.includes(root));
    const ask = buildInstructions({ mode: "ask", root, brief, hasWeb: true, allowShell: false });
    assert.match(ask, /read-only/);
    assert.match(ask, /Cite the file paths/);
    assert.match(ask, /ALWAYS investigate before answering/);
    assert.match(ask, /Never answer from them alone/);
  });
});

describe("plan selection helpers", () => {
  const plan = toPlan("Add auth", {
    researchSummary: "Found express app",
    steps: [
      { title: "Add middleware", description: "Create auth.ts", hints: ["use jwt"], complexity: "medium" },
      { title: "Protect routes", description: "Wire it up", hints: null, complexity: null },
      { title: "Write tests", description: "Cover it", hints: null, complexity: "low" },
    ],
  });

  it("toPlan assigns ids and normalises nulls", () => {
    assert.deepEqual(plan.steps.map((s) => s.id), ["step-1", "step-2", "step-3"]);
    assert.equal(plan.steps[1]!.complexity, undefined);
    assert.equal(plan.researchSummary, "Found express app");
  });

  it("filterSelectedSteps keeps plan order regardless of pick order", () => {
    assert.deepEqual(filterSelectedSteps(plan, ["step-3", "step-1"]).map((s) => s.title), ["Add middleware", "Write tests"]);
    assert.deepEqual(filterSelectedSteps(plan, []), []);
  });

  it("selectSteps uses the prompter", async () => {
    const p = scriptedPrompter([["step-2"]]);
    const picked = await selectSteps(plan, p);
    assert.deepEqual(picked.map((s) => s.id), ["step-2"]);
    assert.equal(p.asked[0]!.kind, "multiselect");
  });

  it("planToMarkdown renders every step", () => {
    const md = planToMarkdown(plan);
    assert.match(md, /### 1\. Add middleware _\(medium\)_/);
    assert.match(md, /- use jwt/);
    assert.match(md, /### 3\. Write tests/);
  });
});

describe("AI error mapper", () => {
  const apiErr = (statusCode: number, body = "") =>
    new APICallError({ message: `HTTP ${statusCode}`, url: "https://openrouter.ai/api/v1/chat/completions", requestBodyValues: {}, statusCode, responseBody: body });

  it("maps provider status codes to friendly messages", () => {
    assert.equal(mapAiError(new MissingApiKeyError()).kind, "missing_key");
    assert.match(mapAiError(new MissingApiKeyError()).hint, /saarthiclaw init/);
    assert.equal(mapAiError(apiErr(401)).kind, "invalid_key");
    assert.equal(mapAiError(apiErr(402)).kind, "payment");
    assert.equal(mapAiError(apiErr(403)).kind, "forbidden");
    assert.equal(mapAiError(apiErr(404)).kind, "model_not_found");
    assert.equal(mapAiError(apiErr(400, '{"error":{"message":"foo/bar is not a valid model ID"}}')).kind, "model_not_found");
    const rl = mapAiError(apiErr(429));
    assert.equal(rl.kind, "rate_limit");
    assert.match(rl.hint, /20 requests\/minute/);
  });

  it("unwraps RetryError (after the SDK's exponential backoff)", () => {
    const retry = new RetryError({ message: "Failed after 4 attempts", reason: "maxRetriesExceeded", errors: [apiErr(429), apiErr(429)] });
    assert.equal(mapAiError(retry).kind, "rate_limit");
  });

  it("detects network failures and timeouts", () => {
    const net = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND openrouter.ai"), { code: "ENOTFOUND" }) });
    assert.equal(mapAiError(net).kind, "network");
    const t = new Error("The operation was aborted due to timeout");
    t.name = "TimeoutError";
    assert.equal(mapAiError(t).kind, "timeout");
    assert.equal(mapAiError(new Error("weird")).kind, "unknown");
  });
});
