// node --test test.mjs : the Codex worker with a stand-in codex binary (no account needed)
import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(tmpdir(), "codex-"));
const ws = path.join(root, "ws");
mkdirSync(path.join(ws, "my-app"), { recursive: true });
mkdirSync(path.join(ws, ".secret"), { recursive: true });
const bin = path.join(root, "codex");
// A stand-in for codex: "login status" says signed in when $root/in exists; "exec" prints JSON
// events, writes a file in the project and the final message to -o
writeFileSync(
  bin,
  `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.0-test"; exit 0; fi
if [ "$1" = "login" ]; then [ -f "${root}/in" ] && { echo "Logged in using ChatGPT"; exit 0; } || { echo "Not logged in"; exit 1; }; fi
echo "$@" >> "${root}/args"
dir=""; out=""; prev=""
for a in "$@"; do [ "$prev" = "-C" ] && dir="$a"; [ "$prev" = "-o" ] && out="$a"; prev="$a"; last="$a"; done
echo '{"type":"item.completed","item":{"type":"command_execution","command":"ls -la"}}'
echo '{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"hello.txt","kind":"add"}]}}'
echo "$last" > "$dir/hello.txt"
echo "Added hello.txt" > "$out"
`,
);
chmodSync(bin, 0o755);
process.env.WORKSPACE = ws;
process.env.CODEX_HOME = path.join(root, "home");
process.env.CODEX_BIN = bin;
mkdirSync(process.env.CODEX_HOME);
const { server, projectDir, projects, eventLine } = await import("./server.mjs");

test("projects are folders directly in ~/code, nothing else", () => {
  assert.deepEqual(projects(ws), ["my-app"]);
  assert.equal(projectDir("my-app", ws), path.join(ws, "my-app"));
  for (const bad of ["../etc", "/etc", ".secret", "my-app/../..", "", "nope"]) assert.throws(() => projectDir(bad, ws), undefined, bad);
});

test("events become short lines", () => {
  assert.equal(eventLine('{"type":"item.completed","item":{"type":"command_execution","command":"npm test"}}'), "command_execution: npm test");
  assert.equal(eventLine('{"type":"item.delta","item":{"type":"reasoning","text":"hmm"}}'), null);
});

test("a job: refused until signed in, then runs in the project and reports the result", async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, b) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
  let h = await (await fetch(base + "/health")).json();
  assert.equal(h.loggedIn, false);
  let r = await post("/jobs", { task: "add a hello file", project: "my-app" });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /login --device-auth/);
  writeFileSync(path.join(root, "in"), "");
  h = await (await fetch(base + "/health")).json();
  assert.deepEqual([h.loggedIn, h.projects], [true, ["my-app"]]);
  assert.equal((await post("/jobs", { task: "x", project: "my-app" })).status, 400);
  assert.equal((await post("/jobs", { task: "add a hello file", project: "../etc" })).status, 400);
  r = await post("/jobs", { task: "--add a hello file", project: "my-app" });
  assert.equal(r.status, 201);
  const { id } = await r.json();
  let j;
  for (let i = 0; i < 50; i++) {
    j = await (await fetch(`${base}/jobs/${id}`)).json();
    if (!["queued", "running"].includes(j.status)) break;
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.equal(j.status, "done", JSON.stringify(j));
  assert.equal(j.result, "Added hello.txt");
  assert.deepEqual(j.log, ["command_execution: ls -la", "file_change: add hello.txt"]);
  const { readFileSync } = await import("node:fs");
  assert.equal(readFileSync(path.join(ws, "my-app", "hello.txt"), "utf8").trim(), "--add a hello file", "a task starting with -- is the prompt, not an option");

  // Web research: read-only, with live search, in its own folder (not a project)
  assert.equal((await post("/research", { question: "short" })).status, 400);
  r = await post("/research", { question: "best podcast microphones under $100 in 2026", format: "a table: mic, price, why" });
  assert.equal(r.status, 201);
  const rid = (await r.json()).id;
  for (let i = 0; i < 50; i++) {
    j = await (await fetch(`${base}/jobs/${rid}`)).json();
    if (!["queued", "running"].includes(j.status)) break;
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.equal(j.status, "done", JSON.stringify(j));
  assert.deepEqual([j.kind, j.project, j.changed], ["research", "research", []]);
  const args = readFileSync(path.join(root, "args"), "utf8");
  const call = args.slice(args.lastIndexOf("exec --skip-git-repo-check"));
  assert.match(call, /^exec --skip-git-repo-check -s read-only --search -C \S+research\/[a-f0-9]{12} /);
  assert.match(call, /best podcast microphones under \$100 in 2026[\s\S]*a table: mic, price, why[\s\S]*source URL/);
  assert.doesNotMatch(args.slice(0, args.lastIndexOf("exec --skip-git-repo-check")), /--search/, "coding jobs don't get web search");
  server.close();
});
