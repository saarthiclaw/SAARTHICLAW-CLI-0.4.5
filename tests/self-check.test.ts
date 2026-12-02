import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { selfCheck, checkHtmlTags, checkJsSyntax, checkCssBraces, checkJson, checkReferences } from "../modes/agent/self-check";
import { findRelevantFiles, keywords } from "../context/relevant-files";
import { runAgentTask } from "../modes/agent/orchestrator";
import { agentCalls, mockModel, quiet, scriptedPrompter, testSession, textResult, tmpDir, toolCallsResult, write } from "./helpers";

const exists = (set: string[]) => (p: string) => set.includes(p);

describe("self-check", () => {
  it("finds JS, JSON, HTML and CSS problems and accepts good files", () => {
    assert.match(checkJsSyntax("a.js", "function x( {")!.message, /syntax error/);
    assert.equal(checkJsSyntax("a.js", "const a = 1;\nexport default a;\n"), null, "ES module parses");
    assert.equal(checkJsSyntax("m.mjs", "import x from './x.js';\nexport const y = x;\n"), null);
    assert.match(checkJsSyntax("m.mjs", "export const = 1;")!.message, /syntax error/);
    assert.equal(checkJsSyntax("App.js", "export default function App(){ return (<div className=\"a\"><b>x</b></div>); }"), null, "JSX skipped");
    assert.match(checkJson("p.json", '{"a":1,}')!.message, /Invalid JSON/);
    assert.equal(checkJson("tsconfig.json", '{ // comment\n "a": 1 }'), null);
    const html = checkHtmlTags("i.html", "<div>\n<section>\n<p>hi\n</div>\n<script>if (a < b) { x = '<div>'; }</script>");
    assert.deepEqual(html.map((p) => p.message), ["HTML: <section> is never closed"]);
    assert.equal(html[0]!.line, 2);
    assert.deepEqual(checkHtmlTags("ok.html", "<!doctype html><html><body><div><img src=a.png><br></div></body></html>"), []);
    assert.match(checkCssBraces("s.css", "a { color: red;\nb { }")!.message, /unclosed/);
    assert.equal(checkCssBraces("s.css", "a { content: '}'; }"), null);
  });

  it("finds broken local links but ignores URLs, routes and existing files", () => {
    const html = '<link href="style.css"><script src="js/app.js"></script><img src="img/logo.png"><a href="about.html">x</a><a href="https://x.com/a.html">y</a><a href="/login">z</a><a href="#top">t</a>';
    const out = checkReferences({ path: "index.html", content: html }, exists(["style.css", "js/app.js"]));
    assert.deepEqual(out.map((p) => p.message), ['Broken link: "img/logo.png" — no such file in the project', 'Broken link: "about.html" — no such file in the project']);
    const js = checkReferences({ path: "src/a.js", content: "import b from './b';\nconst c = require('../lib/c');\nimport x from 'react';" }, exists(["src/b.js", "lib/c/index.js"]));
    assert.deepEqual(js, []);
    assert.equal(checkReferences({ path: "css/s.css", content: "a{background:url('../img/bg.png')}" }, exists([])).length, 1);
    assert.equal(checkReferences({ path: "index.html", content: '<link href="/css/a.css">' }, exists(["public/css/a.css"])).length, 0, "root paths may be served from public/");
  });

  it("selfCheck runs everything on staged files", () => {
    const p = selfCheck([{ path: "index.html", content: '<div><a href="login.html">Login</a>' }, { path: "notes.txt", content: "<div>" }], exists([]));
    assert.equal(p.length, 2);
  });
});

describe("smart file finder", () => {
  it("ranks files by name and content; skips small projects", () => {
    const files: Record<string, string> = { "index.html": "<h1>Home</h1>", "src/auth/login.js": "export function login(user){}", "css/login.css": ".login{}", "src/cart.js": "cart" };
    for (let i = 0; i < 30; i++) files[`docs/page${i}.md`] = "notes";
    const src = { list: () => Object.keys(files), read: (p: string) => files[p] ?? null };
    const found = findRelevantFiles("login page ka button theek karo", src);
    assert.deepEqual(found.slice(0, 2).map((f) => f.path).sort(), ["css/login.css", "src/auth/login.js"]);
    assert.deepEqual(findRelevantFiles("login", { list: () => ["a.js"], read: () => "login" }), [], "small project: tree is enough");
    assert.ok(!keywords("please add the login karo").includes("karo"));
  });
});

describe("agent self-check round", () => {
  it("asks the AI to fix a broken link it staged, then stops", async () => {
    const root = tmpDir("sc-selfcheck-");
    write(root, "index.html", "<h1>Home</h1>\n");
    const model = mockModel([
      toolCallsResult([{ name: "modify_file", input: { path: "index.html", content: '<h1>Home</h1>\n<a href="login.html">Login</a>\n' } }]),
      textResult("Added a login link."),
      toolCallsResult([{ name: "create_file", input: { path: "login.html", content: "<form></form>\n" } }]),
      textResult("Created login.html."),
    ]);
    const session = testSession(root, scriptedPrompter(["review", "reject", "reject"]), model);
    const { output } = await quiet(() => runAgentTask(session, "add a login link", { allowShell: false }));
    const fixPrompt = JSON.stringify(agentCalls(model)[2]!.prompt);
    assert.match(fixPrompt, /self-check[^"]*found these problems/);
    assert.match(fixPrompt, /Broken link: \\"login.html\\"/);
    assert.match(output, /Self-check: the problems were fixed/);
  });
});
