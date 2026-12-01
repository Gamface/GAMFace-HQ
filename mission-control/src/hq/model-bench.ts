// Jarvis compares local models himself ("compare qwen3:14b with gemma3:27b"): the models.*
// tools. Each model gets the same four checks on this PC's Ollama:
//  - speed: tokens a second on a 320-token writing reply, and how long the first answer takes
//  - fit: how much of the model sits on the graphics card (the rest runs slower, in RAM)
//  - routing JSON: picks the right agent, as HQ's router must
//  - tool-call JSON: names the right tool and arguments, as HQ's tools agent must
// plus a writing sample to read. Missing models are pulled first (asks, since they're big).
// Same checks as scripts/bench-models.sh.

import type { LocalToolServer } from "./tools";

type Fetch = typeof fetch;
type Msg = { role: "system" | "user"; content: string };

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
}

interface ChatReply {
  message?: { content?: string };
  eval_count?: number;
  eval_duration?: number;
  load_duration?: number;
  prompt_eval_duration?: number;
}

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

  private async chat(model: string, messages: Msg[], json: boolean, numPredict: number): Promise<ChatReply> {
    const body = { model, messages, stream: false, think: false, keep_alive: "2m", ...(json ? { format: "json" } : {}), options: { num_ctx: 8192, num_predict: numPredict, temperature: 0.3 } };
    try {
      return await this.api<ChatReply>("/api/chat", body);
    } catch (e) {
      // A model without the think switch refuses it
      if (!/think/i.test(String(e))) throw e;
      const { think: _drop, ...rest } = body;
      return this.api<ChatReply>("/api/chat", rest);
    }
  }

  async run(models: string[], opts: { pull: boolean; log?: (line: string) => void } = { pull: false }): Promise<BenchRow[]> {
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
          tokensPerSec: Math.round(((w.eval_count ?? 0) / Math.max(1e-9, (w.eval_duration ?? 0) / 1e9)) * 10) / 10,
          firstSec: Math.round((((w.load_duration ?? 0) + (w.prompt_eval_duration ?? 0)) / 1e9) * 10) / 10,
          gpuPct: mine?.size ? Math.round((100 * mine.size_vram) / mine.size) : undefined,
          sizeGB: mine?.size ? Math.round((mine.size / 1024 ** 3) * 10) / 10 : undefined,
          routeOk: judgeRoute(r.message?.content ?? ""),
          toolOk: judgeTool(t.message?.content ?? ""),
          sample: (w.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim(),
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

export function benchReport(rows: BenchRow[], current?: string): string {
  const yes = (v?: boolean) => (v === undefined ? "" : v ? "✅" : "❌");
  const table = rows
    .map((r) =>
      r.error ? `| ${r.model} | ${r.error} | | | | |` : `| ${r.model} | ${r.tokensPerSec} | ${r.firstSec} s | ${r.gpuPct ?? "?"}% of ${r.sizeGB ?? "?"} GB | ${yes(r.routeOk)} | ${yes(r.toolOk)} |`,
    )
    .join("\n");
  const samples = rows.filter((r) => r.sample).map((r) => `### ${r.model}\n\n${r.sample!.slice(0, 1500)}`).join("\n\n");
  return (
    `| Model | Tokens/s | First answer | On the graphics card | Routing JSON | Tool-call JSON |\n|---|---|---|---|---|---|\n${table}\n\n` +
    `About 15 tokens/s feels interactive; Live talk wants 25+. The planner, router and tools roles need both JSON checks.\n\n${recommend(rows, current)}` +
    (samples ? `\n\n## Writing samples\n\n${samples}` : "")
  );
}

/** Jarvis's models.* tools. */
export function modelTools(base: string, currentPlanner: () => string, fetchImpl: Fetch = fetch): LocalToolServer {
  const bench = new ModelBench(base, fetchImpl);
  const list = (v: unknown) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s]+/) : []).map((x) => String(x).trim()).filter((x) => /^[a-z0-9][a-z0-9._:/-]{1,80}$/i.test(x)).slice(0, 5);
  return {
    name: "models",
    description: "This PC's local models (Ollama): which are installed, and a side-by-side test of speed, graphics-card fit, routing and tool-call JSON, and writing",
    notes:
      'To compare models: models.compare with the model names (e.g. ["qwen3:14b", "gemma3:27b", "qwen3:30b"]); pull: true downloads missing ones (big: 15-20 GB each, minutes to hours). ' +
      "Run it when HQ and ComfyUI are idle. Report the table and the recommendation; switching models is the user's call (Models page or \"switch the planner to …\").",
    timeoutMs: 3 * 3600_000,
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
        description: "Tests local models side by side: tokens a second, first-answer time, how much fits on the graphics card, routing JSON, tool-call JSON, and a writing sample. Can download missing models first.",
        inputSchema: {
          type: "object",
          properties: {
            models: { type: "array", items: { type: "string" }, description: 'up to 5 Ollama model names, e.g. ["qwen3:14b", "gemma3:27b", "qwen3:30b"]' },
            pull: { type: "boolean", description: "download models that aren't installed (15-20 GB each); default false" },
          },
          required: ["models"],
        },
        // It uses the graphics card for minutes and may download gigabytes: asks first
        readOnly: false,
        annotations: { destructiveHint: false },
        run: async (a) => {
          const models = list(a.models);
          if (!models.length) return { text: 'Name the models to compare, e.g. ["qwen3:14b", "gemma3:27b"]', isError: true };
          const rows = await bench.run(models, { pull: a.pull === true });
          return { text: benchReport(rows, currentPlanner()), isError: rows.every((r) => r.error) };
        },
      },
    ],
  };
}
