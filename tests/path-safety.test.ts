import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  globToRegExp,
  isExcludedPath,
  isSecretPath,
  matchesPattern,
  PathSafetyError,
  resolveInsideRoot,
} from "../modes/agent/path-safety";
import { DEFAULT_EXCLUDE_PATTERNS } from "../config";
import { tmpDir, write } from "./helpers";

describe("workspace jail (resolveInsideRoot)", () => {
  const parent = tmpDir();
  const root = path.join(parent, "my project");
  fs.mkdirSync(root);
  write(root, "src/a.ts", "x");
  write(parent, "outside.txt", "secret");

  it("resolves normal relative paths (with spaces in the root)", () => {
    assert.equal(resolveInsideRoot(root, "src/a.ts"), path.join(root, "src", "a.ts"));
    assert.equal(resolveInsideRoot(root, "./src/../src/a.ts"), path.join(root, "src", "a.ts"));
    assert.equal(resolveInsideRoot(root, "."), root);
    assert.equal(resolveInsideRoot(root, ""), root);
  });

  it("allows not-yet-existing nested paths", () => {
    assert.equal(resolveInsideRoot(root, "new/deep/file.ts"), path.join(root, "new", "deep", "file.ts"));
  });

  it("rejects .. traversal", () => {
    assert.throws(() => resolveInsideRoot(root, "../outside.txt"), PathSafetyError);
    assert.throws(() => resolveInsideRoot(root, "src/../../outside.txt"), PathSafetyError);
    assert.throws(() => resolveInsideRoot(root, ".."), PathSafetyError);
  });

  it("does not confuse '..foo' file names with traversal", () => {
    assert.equal(resolveInsideRoot(root, "..foo"), path.join(root, "..foo"));
  });

  it("rejects absolute paths outside the root but accepts ones inside", () => {
    assert.throws(() => resolveInsideRoot(root, path.join(parent, "outside.txt")), PathSafetyError);
    assert.throws(() => resolveInsideRoot(root, "/etc/passwd"), PathSafetyError);
    assert.equal(resolveInsideRoot(root, path.join(root, "src", "a.ts")), path.join(root, "src", "a.ts"));
  });

  it("treats Windows-style separators as separators", () => {
    assert.equal(resolveInsideRoot(root, "src\\a.ts"), path.join(root, "src", "a.ts"));
    assert.throws(() => resolveInsideRoot(root, "src\\..\\..\\outside.txt"), PathSafetyError);
    if (process.platform !== "win32") {
      assert.throws(() => resolveInsideRoot(root, "C:\\Windows\\system32"), PathSafetyError);
      assert.throws(() => resolveInsideRoot(root, "\\\\server\\share"), PathSafetyError);
    }
  });

  it("rejects NUL bytes", () => {
    assert.throws(() => resolveInsideRoot(root, "a\0b"), PathSafetyError);
  });

  it("rejects symlinks that resolve outside the root", { skip: process.platform === "win32" }, () => {
    fs.symlinkSync(parent, path.join(root, "escape-dir"));
    fs.symlinkSync(path.join(parent, "outside.txt"), path.join(root, "escape-file"));
    fs.symlinkSync(path.join(parent, "does-not-exist"), path.join(root, "dangling"));
    assert.throws(() => resolveInsideRoot(root, "escape-dir/outside.txt"), PathSafetyError);
    assert.throws(() => resolveInsideRoot(root, "escape-dir/new-file.txt"), PathSafetyError);
    assert.throws(() => resolveInsideRoot(root, "escape-file"), PathSafetyError);
    assert.throws(() => resolveInsideRoot(root, "dangling"), PathSafetyError);
  });

  it("allows symlinks that stay inside the root", { skip: process.platform === "win32" }, () => {
    fs.symlinkSync(path.join(root, "src"), path.join(root, "src-link"));
    assert.equal(resolveInsideRoot(root, "src-link/a.ts"), path.join(root, "src-link", "a.ts"));
  });
});

describe("exclude and secret patterns", () => {
  it("glob conversion", () => {
    assert.ok(globToRegExp("*.log").test("debug.log"));
    assert.ok(!globToRegExp("*.log").test("dir/debug.log"));
    assert.ok(globToRegExp("src/**/*.ts").test("src/a/b/c.ts"));
    assert.ok(globToRegExp("**/*.md").test("docs/readme.md"));
  });

  it("default excludes cover .git, .next, node_modules, dist and *.log", () => {
    const ex = (p: string) => isExcludedPath(p, DEFAULT_EXCLUDE_PATTERNS);
    assert.ok(ex(".git/config"));
    assert.ok(ex(".next/cache/x"));
    assert.ok(ex("node_modules/ai/index.js"));
    assert.ok(ex("packages/web/node_modules/x"));
    assert.ok(ex("dist/index.js"));
    assert.ok(ex("logs/server.log"));
    assert.ok(!ex("src/next.ts"), "'next' alone must not be excluded");
    assert.ok(!ex("src/_git.ts"));
    assert.ok(!ex("src/catalog.ts"), "'*log' bug: catalog.ts must not be excluded");
    assert.ok(!ex("src/index.ts"));
  });

  it("secrets are always blocked", () => {
    for (const p of [".env", ".env.local", "config/.env.production", "certs/server.pem", "id_rsa", "id_ed25519.pub", ".npmrc", ".saarthiclaw/config.json", ".ssh/known_hosts"]) {
      assert.ok(isSecretPath(p), p);
    }
    for (const p of ["src/env.ts", "environment.md", "README.md", "src/keys.ts"]) {
      assert.ok(!isSecretPath(p), p);
    }
  });

  it("patterns with a slash match path prefixes", () => {
    assert.ok(matchesPattern("src/generated/x.ts", "src/generated"));
    assert.ok(!matchesPattern("lib/generated/x.ts", "src/generated"));
  });
});
