import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigError, DEFAULT_MODEL, loadConfig, writeProjectConfig } from "../config";
import { parseDotenv, upsertDotenv } from "../config/dotenv";
import { ensureGitignoreEntries, ensureGitignore } from "../config/gitignore";
import { findWorkspaceRoot } from "../config/workspace";
import { maskSecret, redactSecrets } from "../config/mask";
import { tmpDir, write } from "./helpers";

describe(".env parsing", () => {
  it("handles spaces, quotes, export, comments and CRLF", () => {
    const env = parseDotenv(
      [
        "# comment",
        "OPENROUTER_API_KEY = sk-or-abc ",
        "export MODEL=qwen/qwen3-coder:free",
        'QUOTED="a b # not comment"',
        "SINGLE='x y'",
        "INLINE=value # trailing",
        'ESC="line1\\nline2"',
        "EMPTY=",
        "garbage line",
      ].join("\r\n"),
    );
    assert.equal(env.OPENROUTER_API_KEY, "sk-or-abc");
    assert.equal(env.MODEL, "qwen/qwen3-coder:free");
    assert.equal(env.QUOTED, "a b # not comment");
    assert.equal(env.SINGLE, "x y");
    assert.equal(env.INLINE, "value");
    assert.equal(env.ESC, "line1\nline2");
    assert.equal(env.EMPTY, "");
    assert.equal(Object.keys(env).length, 7);
  });

  it("upsert preserves other lines and is idempotent", () => {
    const src = "# keep me\nA=1\nOPENROUTER_API_KEY = old\n";
    const once = upsertDotenv(src, { OPENROUTER_API_KEY: "new", B: "two words", C: undefined });
    assert.equal(once, '# keep me\nA=1\nOPENROUTER_API_KEY=new\nB="two words"\n');
    assert.equal(upsertDotenv(once, { OPENROUTER_API_KEY: "new", B: "two words" }), once);
    assert.equal(parseDotenv(once).B, "two words");
  });
});

describe(".gitignore update", () => {
  it("adds missing entries once and never duplicates", () => {
    const once = ensureGitignoreEntries("node_modules\n/.env\n", [".env", ".saarthiclaw/"]);
    assert.equal(once.match(/\.env/g)!.length, 1);
    assert.ok(once.includes(".saarthiclaw/"));
    assert.equal(ensureGitignoreEntries(once, [".env", ".saarthiclaw/"]), once);
  });

  it("creates the file when missing", () => {
    const root = tmpDir();
    assert.equal(ensureGitignore(root, [".env"]), true);
    assert.equal(ensureGitignore(root, [".env"]), false);
    assert.match(fs.readFileSync(path.join(root, ".gitignore"), "utf8"), /^# SaarthiClaw.*\n\.env\n$/);
  });
});

describe("config precedence", () => {
  function fixture() {
    const root = tmpDir();
    const userDir = path.join(root, "home", ".saarthiclaw");
    fs.mkdirSync(userDir, { recursive: true });
    write(root, "package.json", "{}");
    return { root, userDir };
  }

  it("defaults when nothing is configured", () => {
    const { root, userDir } = fixture();
    const c = loadConfig({ root, env: {}, userDir });
    assert.equal(c.model, DEFAULT_MODEL);
    assert.equal(c.openrouterApiKey, undefined);
    assert.equal(c.allowShellExecution, false);
    assert.deepEqual(c.maxSteps, { ask: 20, plan: 30, agent: 40 });
    assert.equal(c.sources.model, "default");
  });

  it("flags > env > .env > project config > user config", () => {
    const { root, userDir } = fixture();
    fs.writeFileSync(path.join(userDir, "config.json"), JSON.stringify({ model: "user/model", openrouterApiKey: "user-key", maxSteps: { ask: 5 }, excludePatterns: ["user-ex"] }));
    writeProjectConfig(root, { model: "project/model", maxSteps: { agent: 7 }, excludePatterns: ["proj-ex"] });
    write(root, ".env", "OPENROUTER_DEFAULT_MODEL=dotenv/model\nOPENROUTER_API_KEY=dotenv-key\n");

    let c = loadConfig({ root, env: {}, userDir });
    assert.equal(c.model, "dotenv/model");
    assert.equal(c.openrouterApiKey, "dotenv-key");
    assert.equal(c.sources.openrouterApiKey, ".env");
    assert.deepEqual(c.maxSteps, { ask: 5, plan: 30, agent: 7 });
    assert.ok(c.excludePatterns.includes("proj-ex") && c.excludePatterns.includes("user-ex") && c.excludePatterns.includes(".git"));

    c = loadConfig({ root, env: { OPENROUTER_DEFAULT_MODEL: "env/model", OPENROUTER_API_KEY: "env-key" }, userDir });
    assert.equal(c.model, "env/model");
    assert.equal(c.openrouterApiKey, "env-key");
    assert.equal(c.sources.model, "env");

    c = loadConfig({ root, env: { OPENROUTER_DEFAULT_MODEL: "env/model" }, userDir, flags: { model: "flag/model", allowShell: true } });
    assert.equal(c.model, "flag/model");
    assert.equal(c.sources.model, "flag");
    assert.equal(c.allowShellExecution, true);

    fs.rmSync(path.join(root, ".env"));
    c = loadConfig({ root, env: {}, userDir });
    assert.equal(c.model, "project/model");
    assert.equal(c.openrouterApiKey, "user-key");
    assert.equal(c.sources.openrouterApiKey, "user");
  });

  it("accepts legacy TELEGRAM_BOT_ID with a deprecation warning", () => {
    const { root, userDir } = fixture();
    const c = loadConfig({ root, env: { TELEGRAM_BOT_ID: "12345" }, userDir });
    assert.equal(c.telegramOwnerId, "12345");
    assert.equal(c.warnings.length, 1);
    assert.match(c.warnings[0]!, /TELEGRAM_OWNER_ID/);
    const c2 = loadConfig({ root, env: { TELEGRAM_BOT_ID: "1", TELEGRAM_OWNER_ID: "2" }, userDir });
    assert.equal(c2.telegramOwnerId, "2");
    assert.equal(c2.warnings.length, 0);
  });

  it("empty env values are treated as unset", () => {
    const { root, userDir } = fixture();
    const c = loadConfig({ root, env: { OPENROUTER_API_KEY: "  ", OPENROUTER_DEFAULT_MODEL: "" }, userDir });
    assert.equal(c.openrouterApiKey, undefined);
    assert.equal(c.model, DEFAULT_MODEL);
  });

  it("invalid config files produce a friendly ConfigError", () => {
    const { root, userDir } = fixture();
    write(root, ".saarthiclaw/config.json", '{"maxSteps": {"ask": "lots"}}');
    assert.throws(() => loadConfig({ root, env: {}, userDir }), (e: unknown) => e instanceof ConfigError && /maxSteps\.ask/.test((e as Error).message));
    write(root, ".saarthiclaw/config.json", "{not json");
    assert.throws(() => loadConfig({ root, env: {}, userDir }), ConfigError);
  });
});

describe("workspace root + masking", () => {
  it("walks up to the nearest package.json or .git", () => {
    const root = tmpDir();
    write(root, "package.json", "{}");
    const sub = path.join(root, "a", "b");
    fs.mkdirSync(sub, { recursive: true });
    assert.equal(findWorkspaceRoot(sub), root);
  });

  it("masks secrets", () => {
    assert.equal(maskSecret("sk-or-v1-1234567890abcdef"), "sk-o…cdef");
    assert.equal(maskSecret(undefined), "(not set)");
    assert.ok(!redactSecrets("key=sk-or-v1-1234567890abcdef", ["sk-or-v1-1234567890abcdef"]).includes("1234567890"));
  });
});
