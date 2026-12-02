import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { syncWorkspace, readWorkspaceState, scanLocal } from "../team/workspace";
import { sha256Hex } from "../team/store";
import { TeamApiError, type TeamClient, type WorkspaceChanges, type WorkspacePushChange } from "../team/client";
import { tmpDir, write } from "./helpers";

/** In-memory stand-in for the dashboard's workspace API (same hash rules as the server). */
class FakeWebsite {
  files = new Map<string, string>();
  versions: Array<{ id: number; message: string; authorName: string; files: Array<{ path: string; after: string | null; afterHash: string | null }> }> = [];
  apply(changes: Array<{ path: string; after: string | null }>, who = "web") {
    const id = this.versions.length + 1;
    for (const c of changes) c.after === null ? this.files.delete(c.path) : this.files.set(c.path, c.after);
    this.versions.push({ id, message: "x", authorName: who, files: changes.map((c) => ({ path: c.path, after: c.after, afterHash: c.after === null ? null : sha256Hex(c.after) })) });
    return id;
  }
  client(): TeamClient {
    const self = this;
    return {
      async workspace(since: number): Promise<WorkspaceChanges> {
        const latestVersionId = self.versions.length;
        if (!since) return { latestVersionId, snapshot: [...self.files].map(([p, c]) => ({ path: p, content: c, hash: sha256Hex(c) })) };
        return { latestVersionId, versions: self.versions.filter((v) => v.id > since) };
      },
      async pushWorkspace(changes: WorkspacePushChange[]) {
        for (const c of changes) {
          const cur = self.files.get(c.path);
          if ((cur === undefined ? null : sha256Hex(cur)) !== c.baseHash) throw new TeamApiError("conflict", 409, "CONFLICT");
        }
        const id = self.apply(changes.map((c) => ({ path: c.path, after: c.content })), "laptop");
        return { version: { id, files: changes.map((c) => c.path) } };
      },
    } as unknown as TeamClient;
  }
}

const read = (root: string, p: string) => (fs.existsSync(path.join(root, p)) ? fs.readFileSync(path.join(root, p), "utf8") : null);

describe("team watch: laptop folder <-> website", () => {
  it("first sync from an Admin folder uploads it; website changes then come down; local edits go up", async () => {
    const root = tmpDir();
    write(root, "index.html", "<h1>Todo</h1>\n");
    write(root, "style.css", "body{background:white}\n");
    write(root, ".env", "SECRET=1\n");
    write(root, "node_modules/x/i.js", "x");
    const site = new FakeWebsite();
    let r = await syncWorkspace(root, site.client(), { canPush: true });
    assert.deepEqual(r.pushed.sort(), ["index.html", "style.css"]);
    assert.ok(!site.files.has(".env") && !site.files.has("node_modules/x/i.js"), "secrets and node_modules never leave the laptop");

    // Approved change on the website → written into the folder.
    site.apply([{ path: "style.css", after: "body{background:red}\n" }]);
    r = await syncWorkspace(root, site.client(), { canPush: true });
    assert.deepEqual(r.pulled, ["style.css"]);
    assert.equal(read(root, "style.css"), "body{background:red}\n");
    assert.deepEqual(r.pushed, [], "pulling does not bounce the file back");

    // Admin edits locally → pushed as a version.
    write(root, "index.html", "<h1>My Todos</h1>\n");
    fs.unlinkSync(path.join(root, "style.css"));
    r = await syncWorkspace(root, site.client(), { canPush: true });
    assert.deepEqual(r.pushed.sort(), ["index.html", "style.css"]);
    assert.equal(site.files.get("index.html"), "<h1>My Todos</h1>\n");
    assert.ok(!site.files.has("style.css"));
    r = await syncWorkspace(root, site.client(), { canPush: true });
    assert.deepEqual([r.pulled, r.pushed, r.conflicts], [[], [], []], "steady state");
  });

  it("a file changed on both sides is left alone and reported; --prefer settles it", async () => {
    const root = tmpDir();
    const site = new FakeWebsite();
    site.apply([{ path: "app.js", after: "let a = 1;\n" }]);
    let r = await syncWorkspace(root, site.client(), { canPush: true });
    assert.deepEqual(r.pulled, ["app.js"]);

    write(root, "app.js", "let a = 2; // laptop\n");
    site.apply([{ path: "app.js", after: "let a = 3; // website\n" }]);
    r = await syncWorkspace(root, site.client(), { canPush: true });
    assert.deepEqual(r.conflicts, ["app.js"]);
    assert.equal(read(root, "app.js"), "let a = 2; // laptop\n", "local edit kept");
    assert.equal(site.files.get("app.js"), "let a = 3; // website\n", "website not overwritten");

    r = await syncWorkspace(root, site.client(), { canPush: true, prefer: "laptop" });
    assert.deepEqual(r.pushed, ["app.js"]);
    assert.equal(site.files.get("app.js"), "let a = 2; // laptop\n");
    assert.deepEqual(readWorkspaceState(root).conflicts, {});
  });

  it("members only pull; first sync with differing files needs a choice", async () => {
    const root = tmpDir();
    write(root, "a.txt", "mine\n");
    write(root, "only-here.txt", "x\n");
    const site = new FakeWebsite();
    site.apply([{ path: "a.txt", after: "website\n" }, { path: "b.txt", after: "b\n" }]);
    let r = await syncWorkspace(root, site.client(), { canPush: false });
    assert.ok(r.needsChoice);
    assert.deepEqual(r.needsChoice!.differing, ["a.txt"]);
    assert.equal(read(root, "a.txt"), "mine\n", "nothing touched before choosing");

    r = await syncWorkspace(root, site.client(), { canPush: false, prefer: "website" });
    assert.equal(read(root, "a.txt"), "website\n");
    assert.equal(read(root, "b.txt"), "b\n");
    assert.equal(read(root, "only-here.txt"), "x\n", "laptop-only files are never deleted");
    assert.ok(!site.files.has("only-here.txt"), "members do not push");

    write(root, "a.txt", "member edit\n");
    r = await syncWorkspace(root, site.client(), { canPush: false });
    assert.deepEqual(r.pushed, []);
  });

  it("refuses to mass-delete on the website when the folder looks emptied", async () => {
    const root = tmpDir();
    for (let i = 0; i < 40; i++) write(root, `f${i}.txt`, `${i}\n`);
    const site = new FakeWebsite();
    await syncWorkspace(root, site.client(), { canPush: true });
    for (let i = 0; i < 40; i++) fs.unlinkSync(path.join(root, `f${i}.txt`));
    const r = await syncWorkspace(root, site.client(), { canPush: true });
    assert.equal(r.skippedDeletes, 40);
    assert.equal(site.files.size, 40);
    assert.equal(scanLocal(root).size, 0);
  });

  it("never writes outside the folder or into secret files", async () => {
    const root = tmpDir();
    const site = new FakeWebsite();
    site.apply([{ path: "ok.txt", after: "ok\n" }, { path: "../evil.txt", after: "x" }, { path: ".env", after: "X=1" }]);
    await syncWorkspace(root, site.client(), { canPush: false });
    assert.equal(read(root, "ok.txt"), "ok\n");
    assert.equal(fs.existsSync(path.join(root, "..", "evil.txt")), false);
    assert.equal(read(root, ".env"), null);
  });
});
