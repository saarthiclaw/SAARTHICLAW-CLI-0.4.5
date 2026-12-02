import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | undefined;

/** Read our own version from the nearest package.json named "saarthiclaw". */
export function getVersion(): string {
  if (cached) return cached;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const file = path.join(dir, "package.json");
    if (fs.existsSync(file)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as { name?: string; version?: string };
        if (pkg.name && /saarthiclaw$/.test(pkg.name) && pkg.version) {
          cached = pkg.version;
          return cached;
        }
      } catch {
        // keep looking
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  cached = "0.0.0";
  return cached;
}

export const MIN_NODE = "22.12.0";

export function nodeVersionOk(version: string = process.versions.node): boolean {
  const [a, b] = version.split(".").map((n) => Number.parseInt(n, 10));
  const [ma, mb] = MIN_NODE.split(".").map((n) => Number.parseInt(n, 10));
  if (a === undefined || b === undefined) return false;
  return a > ma! || (a === ma && b >= mb!);
}
