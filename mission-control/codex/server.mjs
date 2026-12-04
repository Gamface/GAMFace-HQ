// The Codex worker's HTTP API. Only the harness reaches it (the render network).
//
//   GET  /health              signed in?, Codex version, the projects in ~/code
//   POST /jobs {task, project, model?}   a coding job in one project folder (one at a time)
//   GET  /jobs, /jobs/:id     status, what Codex did, its final answer, the files it changed
//   POST /jobs/:id/cancel
//
// Sign in once:  docker compose exec -it codex codex login --device-auth
import { spawn, execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

const PORT = Number(process.env.PORT || 3060);
const WORKSPACE = process.env.WORKSPACE || "/workspace";
const HOME = process.env.CODEX_HOME || "/codex-home";
const SANDBOX = ["read-only", "workspace-write", "danger-full-access"].includes(process.env.CODEX_SANDBOX) ? process.env.CODEX_SANDBOX : "workspace-write";
const TIMEOUT_MIN = Number(process.env.CODEX_TIMEOUT_MIN || 30);
const CODEX = process.env.CODEX_BIN || "codex";
const STATE = path.join(HOME, "hq-jobs.json");

/** Project names are one folder directly under ~/code: no paths, no hidden folders. */
export function projectDir(name, root = WORKSPACE) {
  const n = String(name ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,80}$/.test(n) || n.includes("..")) throw new Error(`"${n}" isn't a project folder name (a folder directly in ~/code)`);
  const dir = path.join(root, n);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`No folder ${n} in ~/code. Projects: ${projects(root).join(", ") || "none yet"}`);
  return dir;
}

export function projects(root = WORKSPACE) {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name).sort();
  } catch {
    return [];
  }
}

/** A short line for one of Codex's JSON events (what it ran, edited or said). */
export function eventLine(raw) {
  let e;
  try {
    e = JSON.parse(raw);
  } catch {
    return raw.trim().slice(0, 300) || null;
  }
  const item = e.item ?? e.msg ?? e;
  const kind = item.type ?? e.type ?? "";
  const text = item.command ?? item.text ?? item.message ?? (Array.isArray(item.changes) ? item.changes.map((c) => `${c.kind ?? "edit"} ${c.path}`).join(", ") : "") ?? "";
  if (!kind && !text) return null;
  if (/delta|token_count|reasoning/i.test(kind) && !/completed/.test(e.type ?? "")) return null;
  return `${kind}${text ? `: ${String(Array.isArray(text) ? text.join(" ") : text).replace(/\s+/g, " ").slice(0, 300)}` : ""}`;
}

const jobs = [];
const save = () => {
  try {
    writeFileSync(STATE, JSON.stringify(jobs.slice(0, 50).map(({ child: _c, ...j }) => j)));
  } catch {}
};
try {
  for (const j of JSON.parse(readFileSync(STATE, "utf8"))) jobs.push(j.status === "running" || j.status === "queued" ? { ...j, status: "interrupted" } : j);
} catch {}

const run = (cmd, args, opts = {}) =>
  new Promise((resolve) => execFile(cmd, args, { timeout: 20_000, ...opts }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, out: `${stdout}${stderr}` })));

async function loggedIn() {
  const r = await run(CODEX, ["login", "status"], { env: { ...process.env, CODEX_HOME: HOME } });
  return { ok: r.code === 0, detail: r.out.split("\n").filter((l) => l && !/^WARNING/.test(l)).join(" ").slice(0, 200) };
}

async function changedFiles(dir) {
  const r = await run("git", ["-C", dir, "status", "--porcelain"]);
  return r.code === 0 ? r.out.split("\n").filter(Boolean).slice(0, 100) : null;
}

let busy = false;
async function pump() {
  if (busy) return;
  const job = jobs.slice().reverse().find((j) => j.status === "queued");
  if (!job) return;
  busy = true;
  job.status = "running";
  job.startedAt = Date.now();
  save();
  const last = path.join(HOME, `last-${job.id}.txt`);
  // Research jobs: read-only, with live web search, in an empty folder of their own (no project)
  const research = job.kind === "research";
  const args = ["exec", "--skip-git-repo-check", "-s", research ? "read-only" : SANDBOX, ...(research ? ["--search"] : []), "-C", job.dir, "--json", "-o", last, ...(job.model ? ["-m", job.model] : []), "--", job.task];
  await new Promise((resolve) => {
    const child = spawn(CODEX, args, { env: { ...process.env, CODEX_HOME: HOME }, stdio: ["ignore", "pipe", "pipe"] });
    job.child = child;
    let buf = "";
    const take = (chunk) => {
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) {
        const line = eventLine(l);
        if (line) job.log.push(line);
      }
      if (job.log.length > 400) job.log.splice(0, job.log.length - 400);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", (c) => job.log.push(...String(c).split("\n").filter((l) => l.trim() && !/^WARNING: proceeding/.test(l)).map((l) => `stderr: ${l.slice(0, 300)}`)));
    const timer = setTimeout(() => {
      job.log.push(`Stopped after ${TIMEOUT_MIN} minutes`);
      child.kill("SIGTERM");
    }, TIMEOUT_MIN * 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      job.code = code;
      resolve();
    });
    child.on("error", (e) => {
      job.log.push(`Couldn't start Codex: ${e.message}`);
      job.code = -1;
      resolve();
    });
  });
  delete job.child;
  try {
    job.result = readFileSync(last, "utf8").trim().slice(0, 8000);
  } catch {
    job.result = job.result ?? "";
  }
  job.changed = research ? [] : await changedFiles(job.dir);
  job.status = job.status === "cancelled" ? "cancelled" : job.code === 0 ? "done" : "failed";
  if (job.status === "failed" && !job.error) job.error = job.log.filter((l) => /error|fail|stderr/i.test(l)).slice(-3).join(" | ").slice(0, 600) || `Codex exited with ${job.code}`;
  job.finishedAt = Date.now();
  busy = false;
  save();
  void pump();
}

const view = ({ child: _c, dir: _d, ...j }, full = false) => (full ? j : { ...j, log: j.log.slice(-12) });

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const parts = url.pathname.split("/").filter(Boolean);
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      const [login, ver] = await Promise.all([loggedIn(), run(CODEX, ["--version"])]);
      return send(res, 200, { ok: true, loggedIn: login.ok, login: login.detail, version: ver.out.trim().split("\n").pop(), sandbox: SANDBOX, projects: projects(), busy });
    }
    if (req.method === "GET" && url.pathname === "/jobs") return send(res, 200, { jobs: jobs.slice(0, 20).map((j) => view(j)) });
    if (req.method === "GET" && parts[0] === "jobs" && parts.length === 2) {
      const j = jobs.find((x) => x.id === parts[1]);
      return j ? send(res, 200, view(j, true)) : send(res, 404, { error: "No such job" });
    }
    if (req.method === "POST" && parts[0] === "jobs" && parts[2] === "cancel") {
      const j = jobs.find((x) => x.id === parts[1]);
      if (!j || !["queued", "running"].includes(j.status)) return send(res, 400, { error: "That job isn't waiting or running" });
      j.status = "cancelled";
      j.child?.kill("SIGTERM");
      save();
      return send(res, 200, { ok: true });
    }
    // Web research on the ChatGPT subscription (HQ's web.research falls back to this)
    if (req.method === "POST" && url.pathname === "/research") {
      let raw = "";
      for await (const c of req) {
        raw += c;
        if (raw.length > 50_000) return send(res, 413, { error: "Too large" });
      }
      const body = JSON.parse(raw || "{}");
      const question = String(body.question ?? "").trim().slice(0, 4000);
      if (question.length < 10) return send(res, 400, { error: "Ask a research question" });
      if (!(await loggedIn()).ok) return send(res, 409, { error: "Codex isn't signed in yet: run  docker compose exec -it codex codex login --device-auth  and sign in with your ChatGPT account" });
      const id = randomBytes(6).toString("hex");
      const dir = path.join(HOME, "research", id);
      mkdirSync(dir, { recursive: true });
      const shape = String(body.format ?? "").trim().slice(0, 1000);
      const task =
        `Research this on the live web (use web search, several sources) and answer: ${question}\n\n` +
        (shape ? `Answer in this shape: ${shape}\n` : "Answer with a short summary, then the details as a Markdown table or list.\n") +
        "Give the source URL for every fact. Say plainly when something couldn't be found or sources disagree. Don't create or change any files.";
      const job = { id, kind: "research", task, project: "research", dir, status: "queued", log: [], createdAt: Date.now() };
      jobs.unshift(job);
      save();
      void pump();
      return send(res, 201, view(job));
    }
    if (req.method === "POST" && url.pathname === "/jobs") {
      let raw = "";
      for await (const c of req) {
        raw += c;
        if (raw.length > 200_000) return send(res, 413, { error: "Too large" });
      }
      const body = JSON.parse(raw || "{}");
      const task = String(body.task ?? "").trim();
      if (task.length < 5) return send(res, 400, { error: "Describe the coding job" });
      const dir = projectDir(body.project);
      if (!(await loggedIn()).ok) return send(res, 409, { error: "Codex isn't signed in yet: run  docker compose exec -it codex codex login --device-auth  and sign in with your ChatGPT account" });
      const job = { id: randomBytes(6).toString("hex"), task: task.slice(0, 20_000), project: path.basename(dir), dir, model: typeof body.model === "string" && /^[\w.:-]{1,60}$/.test(body.model) ? body.model : undefined, status: "queued", log: [], createdAt: Date.now() };
      jobs.unshift(job);
      save();
      void pump();
      return send(res, 201, view(job));
    }
    send(res, 404, { error: "Not found" });
  } catch (e) {
    send(res, 400, { error: e instanceof Error ? e.message : String(e) });
  }
});

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  mkdirSync(HOME, { recursive: true });
  server.listen(PORT, () => console.log(`Codex worker on :${PORT}; projects in ${WORKSPACE} (${projects().length}); sandbox ${SANDBOX}`));
}
export { server, jobs };
