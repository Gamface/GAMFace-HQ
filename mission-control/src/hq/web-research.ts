// Jarvis's fast web research: web.research. Local first, ChatGPT subscription as the fallback:
//  1. the webagent service (firecrawl/web-agent: search, scrape and parallel workers, with
//     Firecrawl doing the fetching) driven by a local Ollama model;
//  2. if that isn't set up, fails, times out or comes back with next to nothing: the Codex
//     worker's research mode (codex exec --search, read-only) on the ChatGPT login.
// Read-only either way, so routines may use it. Questions go to Firecrawl's servers or to OpenAI;
// a call carrying private notes asks first like any other tool (see useTools in ui.ts).
// For sites that need your logins, or for doing things on a site, the browser agent is the tool.

import type { LocalToolServer } from "./tools";

export type Call = (path: string, init?: { method?: string; body?: unknown }) => Promise<unknown>;

export interface WebResearchDeps {
  /** The webagent service, or null when it isn't set up */
  webagent: Call | null;
  /** The Codex worker, or null when it isn't set up */
  codex: Call | null;
  /** The local model web-agent uses, for the report */
  localModel?: string;
  /** How long to wait for each route (ms) */
  webagentMs?: number;
  codexMs?: number;
  pollMs?: number;
}

/** Whether web-agent's answer is worth keeping (else Codex tries). */
export function goodEnough(text: string): boolean {
  const t = text.trim();
  if (t.length < 120) return false;
  return !/^(i (couldn't|could not|was unable|am unable|can't|cannot)|sorry|unfortunately|no (results|information) (were |was )?found)/i.test(t);
}

/** `p`, or a timeout error after `ms`; the timer is cleared either way. */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((_r, j) => {
    timer = setTimeout(() => j(new Error(`${what} took longer than ${ms >= 60_000 ? `${Math.round(ms / 60000)} min` : `${ms} ms`}`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

export async function research(deps: WebResearchDeps, a: { question: string; format?: string; urls?: string[]; deep?: boolean }): Promise<{ text: string; via: string; note?: string }> {
  const notes: string[] = [];
  if (deps.webagent) {
    try {
      const prompt = `${a.question}${a.format ? `\n\nAnswer in this shape: ${a.format}` : "\n\nStart with a short summary, then the details as a Markdown table or list."}\nGive the source URL for every fact.`;
      const out = (await withTimeout(
        deps.webagent("/v1/run", { method: "POST", body: { prompt, format: "markdown", ...(a.urls?.length ? { urls: a.urls } : {}), ...(a.deep ? { skills: ["deep-research"], maxSteps: 40 } : { maxSteps: 20 }) } }),
        deps.webagentMs ?? 10 * 60_000,
        "web-agent",
      )) as { text?: string; error?: string };
      const text = String(out.text ?? "").trim();
      if (goodEnough(text)) return { text, via: `web-agent with ${deps.localModel ?? "the local model"} (Firecrawl for search and pages)` };
      notes.push(out.error ? `web-agent failed: ${out.error}` : "web-agent's answer was too thin");
    } catch (e) {
      notes.push(`web-agent failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else notes.push("web-agent isn't set up (FIRECRAWL_API_KEY)");
  if (!deps.codex) throw new Error(`${notes.join("; ")}; and the Codex worker isn't set up for the fallback.`);
  type Job = { id: string; status: string; result?: string; error?: string };
  let job = (await deps.codex("/research", { method: "POST", body: { question: a.question, format: a.format ?? "" } })) as Job;
  const until = Date.now() + (deps.codexMs ?? 15 * 60_000);
  while (["queued", "running"].includes(job.status)) {
    if (Date.now() > until) throw new Error(`${notes.join("; ")}; Codex research is still running (job ${job.id}): check later with codex.job_status.`);
    await new Promise((r) => setTimeout(r, deps.pollMs ?? 5000));
    job = (await deps.codex(`/jobs/${job.id}`)) as Job;
  }
  if (job.status !== "done" || !job.result?.trim()) throw new Error(`${notes.join("; ")}; Codex research ${job.status}: ${job.error ?? "no answer"}`);
  return { text: job.result.trim(), via: "Codex web search (ChatGPT subscription)", note: notes.join("; ") };
}

export function webTools(deps: WebResearchDeps): LocalToolServer {
  return {
    name: "web",
    description: "Fast web research with sources: several pages searched and read at once, answered as a summary and a table (prices, competitors, niches, facts). Local model first, ChatGPT subscription as the fallback",
    notes:
      "Use web.research for research questions: comparing products or prices, competitors, Amazon/KDP niches, gathering facts with sources. Say the shape you want in format (e.g. 'a table: title, price, reviews, link'). " +
      "It can't use the user's logins or do anything on a site: for those, the browser agent. Report its sources.",
    timeoutMs: 30 * 60_000,
    tools: [
      {
        name: "research",
        description: "Researches a question on the live web and answers with sources: a short summary and the details as a table or list",
        inputSchema: {
          type: "object",
          properties: {
            question: { type: "string", description: "what to find out, specifically" },
            format: { type: "string", description: "the shape of the answer, e.g. 'a table: product, price, rating, link' (optional)" },
            urls: { type: "array", items: { type: "string" }, description: "pages to start from (optional)" },
            deep: { type: "boolean", description: "a longer, multi-source deep dive (slower); default false" },
          },
          required: ["question"],
        },
        readOnly: true,
        run: async (a) => {
          const question = typeof a.question === "string" ? a.question.trim().slice(0, 4000) : "";
          if (question.length < 8) return { text: "Ask a specific research question", isError: true };
          const urls = Array.isArray(a.urls) ? a.urls.map(String).filter((u) => /^https?:\/\/\S+$/.test(u)).slice(0, 10) : undefined;
          try {
            const r = await research(deps, { question, format: typeof a.format === "string" ? a.format.slice(0, 1000) : undefined, urls, deep: a.deep === true });
            return { text: `${r.text}\n\n(Researched with ${r.via}${r.note ? `; ${r.note}` : ""}.)` };
          } catch (e) {
            return { text: e instanceof Error ? e.message : String(e), isError: true };
          }
        },
      },
    ],
  };
}
