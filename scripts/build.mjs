// Bundles index.ts → dist/index.js (ESM, Node 22, deps external, LF, shebang).
// Uses esbuild directly (the engine tsup wraps) so the build has one small devDependency.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outdir = path.join(root, "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

fs.rmSync(outdir, { recursive: true, force: true });

await build({
  absWorkingDir: root,
  entryPoints: { index: "index.ts" },
  outdir,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  packages: "external",
  sourcemap: false,
  minify: false,
  legalComments: "none",
  charset: "utf8",
  chunkNames: "chunks/[name]-[hash]",
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "warning",
});

// Guarantee LF endings and a single shebang on the entry; make it executable.
for (const file of walk(outdir)) {
  let text = fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
  if (file !== path.join(outdir, "index.js")) text = text.replace(/^#!.*\n/, "");
  fs.writeFileSync(file, text, "utf8");
}
fs.chmodSync(path.join(outdir, "index.js"), 0o755);

const size = walk(outdir).reduce((n, f) => n + fs.statSync(f).size, 0);
console.log(`Built ${pkg.name}@${pkg.version} → dist/ (${(size / 1024).toFixed(1)} KiB, ${walk(outdir).length} files)`);

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}
