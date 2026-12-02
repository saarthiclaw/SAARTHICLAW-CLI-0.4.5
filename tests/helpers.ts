import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import type { LanguageModelV3CallOptions, LanguageModelV3GenerateResult } from "@ai-sdk/provider";
import { loadConfig, type ResolvedConfig } from "../config";
import { createSession, type Session } from "../modes/session";
import { UserCancelledError, type Prompter } from "../tui/prompter";

export function tmpDir(prefix = "sc-test-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function write(root: string, rel: string, content: string): string {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

export const CANCEL = Symbol("cancel");
type Answer = unknown | typeof CANCEL | ((opts: { message: string }) => unknown);

export interface ScriptedPrompter extends Prompter {
  asked: Array<{ kind: string; message: string; initialValue?: unknown }>;
  remaining: () => number;
}

/** A Prompter that replays scripted answers in order and records every question. */
export function scriptedPrompter(answers: Answer[]): ScriptedPrompter {
  const queue = [...answers];
  const asked: Array<{ kind: string; message: string; initialValue?: unknown }> = [];
  const next = async (kind: string, opts: { message: string; initialValue?: unknown }) => {
    asked.push({ kind, message: opts.message, initialValue: opts.initialValue });
    if (queue.length === 0) throw new Error(`Unexpected ${kind} prompt: ${opts.message}`);
    const a = queue.shift();
    if (a === CANCEL) throw new UserCancelledError();
    return typeof a === "function" ? (a as (o: { message: string }) => unknown)(opts) : a;
  };
  return {
    interactive: true,
    asked,
    remaining: () => queue.length,
    select: (o) => next("select", o) as never,
    multiselect: (o) => next("multiselect", o) as never,
    confirm: (o) => next("confirm", o) as never,
    text: (o) => next("text", o) as never,
    password: (o) => next("password", o) as never,
  };
}

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

export function toolCallsResult(calls: Array<{ name: string; input: unknown }>): LanguageModelV3GenerateResult {
  return {
    content: calls.map((c, i) => ({
      type: "tool-call" as const,
      toolCallId: `call_${i}_${c.name}`,
      toolName: c.name,
      input: JSON.stringify(c.input),
    })),
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
    usage,
    warnings: [],
  };
}

export function textResult(text: string): LanguageModelV3GenerateResult {
  return {
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop", raw: "stop" },
    usage,
    warnings: [],
  };
}

type Step = LanguageModelV3GenerateResult | ((opts: LanguageModelV3CallOptions) => Promise<LanguageModelV3GenerateResult>);

/** True for the Agent-mode internal prompt-engineering call (see modes/agent/refine.ts). */
export function isRefineCall(opts: LanguageModelV3CallOptions): boolean {
  const first = opts.prompt[0];
  return first?.role === "system" && String(first.content).includes("prompt engineer inside SaarthiClaw");
}

/**
 * Mock model that returns the given steps in order (repeats the last one).
 * The internal refine call is answered with `refine` (default "KEEP") and does not use up a step.
 */
export function mockModel(steps: Step[], opts: { refine?: string | Error; refineCalls?: LanguageModelV3CallOptions[] } = {}): MockLanguageModelV3 {
  let i = 0;
  return new MockLanguageModelV3({
    doGenerate: async (callOpts) => {
      if (isRefineCall(callOpts)) {
        opts.refineCalls?.push(callOpts);
        if (opts.refine instanceof Error) throw opts.refine;
        return textResult(opts.refine ?? "KEEP");
      }
      const step = steps[Math.min(i++, steps.length - 1)]!;
      return typeof step === "function" ? step(callOpts) : step;
    },
  });
}

export function testConfig(root: string, overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  const cfg = loadConfig({ root, env: {}, userDir: path.join(root, ".no-user-config") });
  return { ...cfg, openrouterApiKey: "sk-or-test-key", ...overrides };
}

export function testSession(
  root: string,
  prompter: Prompter,
  model: MockLanguageModelV3,
  overrides: Partial<ResolvedConfig> = {},
): Session {
  return createSession({ config: testConfig(root, overrides), prompter, model: () => model });
}

/** Run fn with console.log/console.error captured. */
export async function quiet<T>(fn: () => Promise<T>): Promise<{ result: T; output: string }> {
  const out: string[] = [];
  const log = console.log;
  const err = console.error;
  const stderrWrite = process.stderr.write.bind(process.stderr);
  console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  process.stderr.write = ((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const result = await fn();
    return { result, output: out.join("\n") };
  } finally {
    console.log = log;
    console.error = err;
    process.stderr.write = stderrWrite;
  }
}

/** The model calls made by the agent itself (without the internal refine call). */
export function agentCalls(model: MockLanguageModelV3): LanguageModelV3CallOptions[] {
  return model.doGenerateCalls.filter((c) => !isRefineCall(c));
}
