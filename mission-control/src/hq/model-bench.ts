// Jarvis compares local models himself ("compare qwen3:14b with gemma3:27b"): the models.*
// tools. Each model gets the same four checks on this PC's Ollama:
//  - speed: tokens a second on a 320-token writing reply, and how long the first answer takes
//  - fit: how much of the model sits on the graphics card (the rest runs slower, in RAM)
//  - routing JSON: picks the right agent, as HQ's router must
//  - tool-call JSON: names the right tool and arguments, as HQ's tools agent must
// plus a writing sample to read. Missing models are pulled first (asks, since they're big).
// Same checks as scripts/bench-models.sh.
//
// With openset: true each model also runs openset-llm's tests (github.com/opensetlabs/openset-llm,
// bench/), with their prompts and settings (greedy, thinking off):
//  - speed: their 24 prompts x 256 tokens, median tokens a second and first-answer time
//  - coding: their 160 HumanEval + MBPP problems x 512 tokens, pass@1, graded by their evaluate.py
//    in the sandboxed bench-grader container (it runs the models' code)
//  - long context: 5 facts planted in a 4k, 8k and 16k-token document, how many it finds

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { LocalToolServer } from "./tools";

type Fetch = typeof fetch;
type Msg = { role: "system" | "user" | "assistant"; content: string };

const ROUTE: Msg[] = [
  { role: "system", content: 'You route a user\'s request to one agent: planner (chat, plans), coder (code), browser (web research), file (the user\'s notes), tools (studio music and pictures, books, Codex). Reply with JSON only: {"agent": "<key>", "reason": "<a few words>"}' },
  { role: "user", content: "Put lyrics on my All Blacks instrumental and sing them in a male rap voice." },
];
const TOOL: Msg[] = [
  { role: "system", content: 'You use tools. Installed: studio.add_vocals {song, lyrics?, style?}, studio.list_songs {}, books.list_books {}. Reply with JSON only: {"tool": "server.name", "args": {...}} or {"answer": "..."}.' },
  { role: "user", content: "Sing new lyrics about loyalty over the song All Blacks, female soul singer." },
];
const WRITE: Msg[] = [
  { role: "system", content: "You are a skilled novelist. Write vivid, specific prose." },
  { role: "user", content: "Write the opening 200 words of a cozy mystery set in a seaside barbershop at closing time." },
];

export interface BenchRow {
  model: string;
  tokensPerSec?: number;
  firstSec?: number;
  gpuPct?: number;
  sizeGB?: number;
  routeOk?: boolean;
  toolOk?: boolean;
  sample?: string;
  error?: string;
  openset?: OpensetRow;
}

/** One model's results on openset-llm's tests; a part that failed says why in its error. */
export interface OpensetRow {
  speed?: { tokensPerSec: number; firstSec: number; prompts: number };
  speedError?: string;
  coding?: { pass: number; passRaw: number; total: number };
  codingError?: string;
  recall?: { ctx: number; found: number; of: number; tokensPerSec: number; readPerSec: number; error?: string }[];
}

export interface CodeProblem {
  id: string;
  messages: Msg[];
  entry_point: string;
  src_prompt: string;
  test: string;
}

/** openset-llm's tests, loaded from their bench folder, and the grader for the coding answers. */
export interface OpensetSuite {
  prompts: Msg[][];
  problems: CodeProblem[];
  contexts: { ctx: number; messages: Msg[] }[];
  /** Per planted fact: any of these strings in the answer counts as found */
  keys: string[][];
  grade: (p: CodeProblem, text: string) => Promise<{ pass: boolean; passRaw: boolean }>;
}

/** The document sizes the long-context test uses (HQ's own chats run at 8k) */
export const CONTEXTS = [4096, 8192, 16384];

const jsonl = <T>(text: string): T[] =>
  text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);

/** Loads openset-llm's bench files from `dir`; the coding answers are graded by the bench-grader at `graderUrl`. */
export async function opensetSuite(dir: string, graderUrl: string, fetchImpl: Fetch = fetch): Promise<OpensetSuite> {
  const read = (f: string) =>
    readFile(join(dir, f), "utf8").catch(() => {
      throw new Error(`openset-llm's ${f} isn't in ${dir}: clone github.com/opensetlabs/openset-llm next to gamface-hq, or set OPENSET_BENCH_DIR in .env`);
    });
  const prompts = jsonl<{ messages: Msg[] }>(await read("prompts24.jsonl")).map((p) => p.messages);
  const problems = jsonl<CodeProblem>(await read("problems_q160.jsonl"));
  const ctx = JSON.parse(await read("ctx_prompts.json")) as { keys: string[][]; prompts: Record<string, { ctx: number; messages: Msg[] }> };
  const contexts = CONTEXTS.map((n) => ctx.prompts[String(n)]).filter(Boolean);
  const base = graderUrl.replace(/\/+$/, "");
  const grade = async (p: CodeProblem, text: string) => {
    const r = await fetchImpl(`${base}/grade`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ problem: { entry_point: p.entry_point, src_prompt: p.src_prompt, test: p.test }, text }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!r.ok) throw new Error(`bench-grader: ${r.status} ${(await r.text()).slice(0, 200)}`);
    const j = (await r.json()) as { pass?: boolean; pass_raw?: boolean };
    return { pass: j.pass === true, passRaw: j.pass_raw === true };
  };
  return { prompts, problems, contexts, keys: ctx.keys, grade };
}

/** How many planted facts an answer names (openset-llm's ctxrun.py rule: any key, case-insensitive) */
export function factsFound(text: string, keys: string[][]): number {
  const t = text.toLowerCase();
  return keys.filter((ks) => ks.some((k) => t.includes(k.toLowerCase()))).length;
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const round1 = (x: number) => Math.round(x * 10) / 10;
const noThink = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/g, "").trim();

export function judgeRoute(text: string): boolean {
  try {
    return (JSON.parse(text) as { agent?: string }).agent === "tools";
  } catch {
    return false;
  }
}

export function judgeTool(text: string): boolean {
  try {
    const j = JSON.parse(text) as { tool?: string; args?: unknown };
    return j.tool === "studio.add_vocals" && JSON.stringify(j.args ?? {}).toLowerCase().includes("all blacks");
  } catch {
    return false;
  }
}

interface ChatReply {
  message?: { content?: string };
  eval_count?: number;
  eval_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
}

const perSec = (count?: number, ns?: number) => (count ?? 0) / Math.max(1e-9, (ns ?? 0) / 1e9);

/** openset-llm's settings: greedy, fixed seed (thinking is off for every call) */
const GREEDY = { temperature: 0, seed: 0 };

export class ModelBench {
  constructor(
    private readonly base: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  private async api<T>(path: string, body?: unknown, timeoutMs = 30 * 60_000): Promise<T> {
    const r = await this.fetchImpl(`${this.base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
    return (await r.json()) as T;
  }

  async installed(): Promise<{ name: string; sizeGB: number }[]> {
    const t = await this.api<{ models?: { name: string; size: number }[] }>("/api/tags");
    return (t.models ?? []).map((m) => ({ name: m.name, sizeGB: Math.round((m.size / 1024 ** 3) * 10) / 10 }));
  }

  private async chat(model: string, messages: Msg[], json: boolean, numPredict: number, options: Record<string, number> = { num_ctx: 8192, temperature: 0.3 }): Promise<ChatReply> {
    const body = { model, messages, stream: false, think: false, keep_alive: "2m", ...(json ? { format: "json" } : {}), options: { ...options, num_predict: numPredict } };
    try {
      return await this.api<ChatReply>("/api/chat", body);
    } catch (e) {
      // A model without the think switch refuses it
      if (!/think/i.test(String(e))) throw e;
      const { think: _drop, ...rest } = body;
      return this.api<ChatReply>("/api/chat", rest);
    }
  }

  /** openset-llm's tests for one model. Each part runs even if another failed. */
  async openset(model: string, suite: OpensetSuite, log?: (line: string) => void): Promise<OpensetRow> {
    const row: OpensetRow = {};
    try {
      log?.(`${model}: openset speed, ${suite.prompts.length} prompts`);
      const tps: number[] = [];
      const first: number[] = [];
      for (const messages of suite.prompts) {
        const r = await this.chat(model, messages, false, 256, { num_ctx: 4096, ...GREEDY });
        tps.push(perSec(r.eval_count, r.eval_duration));
        first.push(((r.load_duration ?? 0) + (r.prompt_eval_duration ?? 0)) / 1e9);
      }
      if (tps.length) row.speed = { tokensPerSec: round1(median(tps)), firstSec: round1(median(first)), prompts: tps.length };
    } catch (e) {
      row.speedError = e instanceof Error ? e.message : String(e);
    }
    try {
      log?.(`${model}: openset coding, ${suite.problems.length} problems`);
      let pass = 0;
      let passRaw = 0;
      for (const p of suite.problems) {
        const r = await this.chat(model, p.messages, false, 512, { num_ctx: 4096, ...GREEDY });
        const g = await suite.grade(p, noThink(r.message?.content ?? ""));
        pass += g.pass ? 1 : 0;
        passRaw += g.passRaw ? 1 : 0;
      }
      if (suite.problems.length) row.coding = { pass, passRaw, total: suite.problems.length };
    } catch (e) {
      row.codingError = e instanceof Error ? e.message : String(e);
    }
    row.recall = [];
    for (const c of suite.contexts) {
      log?.(`${model}: openset long context, ${c.ctx} tokens`);
      try {
        const r = await this.chat(model, c.messages, false, 128, { num_ctx: c.ctx, ...GREEDY });
        row.recall.push({
          ctx: c.ctx,
          found: factsFound(noThink(r.message?.content ?? ""), suite.keys),
          of: suite.keys.length,
          tokensPerSec: round1(perSec(r.eval_count, r.eval_duration)),
          readPerSec: Math.round(perSec(r.prompt_eval_count, r.prompt_eval_duration)),
        });
      } catch (e) {
        row.recall.push({ ctx: c.ctx, found: 0, of: suite.keys.length, tokensPerSec: 0, readPerSec: 0, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return row;
  }

  async run(models: string[], opts: { pull: boolean; openset?: OpensetSuite; log?: (line: string) => void } = { pull: false }): Promise<BenchRow[]> {
    const have = new Set((await this.installed()).flatMap((m) => [m.name, m.name.replace(/:latest$/, "")]));
    const rows: BenchRow[] = [];
    for (const model of models) {
      try {
        if (!have.has(model)) {
          if (!opts.pull) {
            rows.push({ model, error: "not installed (say pull: true to download it)" });
            continue;
          }
          opts.log?.(`pulling ${model}`);
          await this.api("/api/pull", { model, stream: false }, 2 * 3600_000);
        }
        opts.log?.(`testing ${model}`);
        const w = await this.chat(model, WRITE, false, 320);
        const ps = await this.api<{ models?: { name: string; size: number; size_vram: number }[] }>("/api/ps");
        const mine = (ps.models ?? []).find((x) => x.name === model || x.name === `${model}:latest`);
        const r = await this.chat(model, ROUTE, true, 80);
        const t = await this.chat(model, TOOL, true, 200);
        rows.push({
          model,
          tokensPerSec: round1(perSec(w.eval_count, w.eval_duration)),
          firstSec: round1(((w.load_duration ?? 0) + (w.prompt_eval_duration ?? 0)) / 1e9),
          gpuPct: mine?.size ? Math.round((100 * mine.size_vram) / mine.size) : undefined,
          sizeGB: mine?.size ? Math.round((mine.size / 1024 ** 3) * 10) / 10 : undefined,
          routeOk: judgeRoute(r.message?.content ?? ""),
          toolOk: judgeTool(t.message?.content ?? ""),
          sample: noThink(w.message?.content ?? ""),
          ...(opts.openset ? { openset: await this.openset(model, opts.openset, opts.log) } : {}),
        });
      } catch (e) {
        rows.push({ model, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return rows;
  }
}

/** The pick for the planner/router/tools roles: passes both JSON checks, then the fastest. */
export function recommend(rows: BenchRow[], current?: string): string {
  const ok = rows.filter((r) => !r.error && r.routeOk && r.toolOk && (r.tokensPerSec ?? 0) >= 12);
  if (!ok.length) return "None of these passed both JSON checks at a usable speed: keep the current model for the planner, router and tools.";
  const best = [...ok].sort((a, b) => (b.tokensPerSec ?? 0) - (a.tokensPerSec ?? 0))[0];
  const bigger = ok.filter((r) => r !== best && (r.sizeGB ?? 0) > (best.sizeGB ?? 0) && (r.tokensPerSec ?? 0) >= 15);
  return (
    `Fastest model that passed both JSON checks: ${best.model} (${best.tokensPerSec} tokens/s).` +
    (bigger.length ? ` Bigger and still quick enough: ${bigger.map((r) => `${r.model} (${r.tokensPerSec} tokens/s)`).join(", ")}; try it for the planner and writer, and read the writing samples.` : "") +
    (current && best.model !== current.replace(/^ollama\//, "") ? ` Current planner model: ${current}. To switch, say "switch the planner to ollama/${best.model}" or use the Models page.` : "")
  );
}

const pct = (n: number, of: number) => `${Math.round((1000 * n) / Math.max(1, of)) / 10}%`;

/** The openset-llm part of the report: a table and who did best at coding and at long context. */
export function opensetReport(rows: BenchRow[]): string {
  const tested = rows.filter((r) => r.openset);
  if (!tested.length) return "";
  const head = `| Model | Speed, 24 prompts | First answer | Coding pass@1 | as written | ${CONTEXTS.map((c) => `Facts at ${c / 1024}k`).join(" | ")} |`;
  const line = (r: BenchRow) => {
    const o = r.openset!;
    const speed = o.speed ? `${o.speed.tokensPerSec} tokens/s` : `failed: ${o.speedError ?? "?"}`;
    const first = o.speed ? `${o.speed.firstSec} s` : "";
    const code = o.coding ? `${pct(o.coding.pass, o.coding.total)} (${o.coding.pass}/${o.coding.total})` : `failed: ${o.codingError ?? "?"}`;
    const raw = o.coding ? pct(o.coding.passRaw, o.coding.total) : "";
    const facts = CONTEXTS.map((c) => {
      const x = o.recall?.find((y) => y.ctx === c);
      return !x ? "" : x.error ? `failed: ${x.error.slice(0, 80)}` : `${x.found}/${x.of} (${x.tokensPerSec} tokens/s, reads ${x.readPerSec}/s)`;
    });
    return `| ${r.model} | ${speed} | ${first} | ${code} | ${raw} | ${facts.join(" | ")} |`;
  };
  const coders = tested.filter((r) => r.openset!.coding).sort((a, b) => b.openset!.coding!.pass - a.openset!.coding!.pass);
  const allFacts = tested.filter((r) => (r.openset!.recall ?? []).length && r.openset!.recall!.every((x) => !x.error && x.found === x.of));
  return (
    `## openset-llm tests\n\n` +
    `Their prompts, problems and grader (github.com/opensetlabs/openset-llm, bench/), greedy with thinking off: 24 prompts x 256 tokens for speed (median), 160 HumanEval + MBPP problems x 512 tokens for coding (pass@1; "as written" counts the model's own example code too), and 5 facts planted in a document of each size.\n\n` +
    `${head}\n|${"---|".repeat(5 + CONTEXTS.length)}\n${tested.map(line).join("\n")}\n\n` +
    (coders.length ? `Best at coding: ${coders[0].model} (${pct(coders[0].openset!.coding!.pass, coders[0].openset!.coding!.total)}).` : "No coding scores.") +
    ` ${allFacts.length ? `Found every fact at every size: ${allFacts.map((r) => r.model).join(", ")}.` : "None found every fact at every size."}`
  );
}

export function benchReport(rows: BenchRow[], current?: string): string {
  const yes = (v?: boolean) => (v === undefined ? "" : v ? "✅" : "❌");
  const table = rows
    .map((r) =>
      r.error ? `| ${r.model} | ${r.error} | | | | |` : `| ${r.model} | ${r.tokensPerSec} | ${r.firstSec} s | ${r.gpuPct ?? "?"}% of ${r.sizeGB ?? "?"} GB | ${yes(r.routeOk)} | ${yes(r.toolOk)} |`,
    )
    .join("\n");
  const samples = rows.filter((r) => r.sample).map((r) => `### ${r.model}\n\n${r.sample!.slice(0, 1500)}`).join("\n\n");
  const openset = opensetReport(rows);
  return (
    `| Model | Tokens/s | First answer | On the graphics card | Routing JSON | Tool-call JSON |\n|---|---|---|---|---|---|\n${table}\n\n` +
    `About 15 tokens/s feels interactive; Live talk wants 25+. The planner, router and tools roles need both JSON checks.\n\n${recommend(rows, current)}` +
    (openset ? `\n\n${openset}` : "") +
    (samples ? `\n\n## Writing samples\n\n${samples}` : "")
  );
}

/** Jarvis's models.* tools. `openset` loads openset-llm's tests when a comparison asks for them. */
export function modelTools(base: string, currentPlanner: () => string, fetchImpl: Fetch = fetch, openset?: () => Promise<OpensetSuite>): LocalToolServer {
  const bench = new ModelBench(base, fetchImpl);
  const list = (v: unknown) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s]+/) : []).map((x) => String(x).trim()).filter((x) => /^[a-z0-9][a-z0-9._:/-]{1,80}$/i.test(x)).slice(0, 5);
  return {
    name: "models",
    description: "This PC's local models (Ollama): which are installed, and a side-by-side test of speed, graphics-card fit, routing and tool-call JSON, and writing; optionally openset-llm's speed, coding and long-context tests",
    notes:
      'To compare models: models.compare with the model names (e.g. ["qwen3:14b", "gemma3:27b", "qwen3:30b"]); pull: true downloads missing ones (big: 15-20 GB each, minutes to hours). ' +
      "openset: true adds openset-llm's tests (24 speed prompts, 160 coding problems, facts in 4k/8k/16k documents): 30-90 minutes more per model. " +
      "Run it when HQ and ComfyUI are idle. Report the tables and the recommendation; switching models is the user's call (Models page or \"switch the planner to …\").",
    timeoutMs: 10 * 3600_000,
    tools: [
      {
        name: "installed",
        description: "The local models installed in Ollama, with their sizes",
        inputSchema: { type: "object", properties: {} },
        readOnly: true,
        run: async () => {
          const m = await bench.installed();
          return { text: m.length ? m.map((x) => `- ${x.name} (${x.sizeGB} GB)`).join("\n") : "No models installed." };
        },
      },
      {
        name: "compare",
        description: "Tests local models side by side: tokens a second, first-answer time, how much fits on the graphics card, routing JSON, tool-call JSON, and a writing sample. Can download missing models first, and add openset-llm's speed, coding and long-context tests.",
        inputSchema: {
          type: "object",
          properties: {
            models: { type: "array", items: { type: "string" }, description: 'up to 5 Ollama model names, e.g. ["qwen3:14b", "gemma3:27b", "qwen3:30b"]' },
            pull: { type: "boolean", description: "download models that aren't installed (15-20 GB each); default false" },
            openset: { type: "boolean", description: "also run openset-llm's tests: 24 speed prompts, 160 coding problems (graded in a sandbox), facts in 4k/8k/16k documents; 30-90 minutes more per model; default false" },
          },
          required: ["models"],
        },
        // It uses the graphics card for minutes and may download gigabytes: asks first
        readOnly: false,
        annotations: { destructiveHint: false },
        run: async (a) => {
          const models = list(a.models);
          if (!models.length) return { text: 'Name the models to compare, e.g. ["qwen3:14b", "gemma3:27b"]', isError: true };
          let suite: OpensetSuite | undefined;
          if (a.openset === true) {
            if (!openset) return { text: "openset-llm's tests aren't set up here (OPENSET_BENCH and BENCH_GRADER_URL)", isError: true };
            try {
              suite = await openset();
            } catch (e) {
              return { text: e instanceof Error ? e.message : String(e), isError: true };
            }
          }
          const rows = await bench.run(models, { pull: a.pull === true, openset: suite });
          return { text: benchReport(rows, currentPlanner()), isError: rows.every((r) => r.error) };
        },
      },
    ],
  };
}
