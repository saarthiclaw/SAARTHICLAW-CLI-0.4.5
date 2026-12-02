// Compiles tests/**/*.test.ts with esbuild and runs them with Node's built-in test runner.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testsDir = path.join(root, "tests");
const outdir = path.join(root, ".test-build");

const filter = process.argv.slice(2);
const entries = fs
  .readdirSync(testsDir)
  .filter((f) => f.endsWith(".test.ts"))
  .filter((f) => filter.length === 0 || filter.some((x) => f.includes(x)))
  .map((f) => path.join(testsDir, f));

fs.rmSync(outdir, { recursive: true, force: true });

await build({
  absWorkingDir: root,
  entryPoints: entries,
  outdir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  packages: "external",
  sourcemap: "inline",
  logLevel: "warning",
});

const files = fs.readdirSync(outdir).filter((f) => f.endsWith(".mjs")).map((f) => path.join(outdir, f));
const r = spawnSync(process.execPath, ["--test", "--test-reporter=spec", ...files], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", SAARTHICLAW_TEST: "1" },
});
fs.rmSync(outdir, { recursive: true, force: true });
process.exit(r.status ?? 1);
