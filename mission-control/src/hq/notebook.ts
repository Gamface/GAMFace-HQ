// OpenNotebookLM (github.com/Gamface/opennotebook, installed with its hq/setup.sh) as HQ's
// evidence engine. HQ keeps the evidence, not just the answer: every claim carries the
// excerpt that supports it, where that is in the source (offsets, page, section, timestamp),
// and whether OpenNotebookLM's own check found the sentence supported. A passage opens from
// HQ at the exact span (the harness fetches the source and highlights it), and a video
// citation opens YouTube at the cited moment.
//
// OpenNotebookLM still answers when its model connection fails, with source excerpts only,
// labelled model_used: "fallback". HQ never passes that off as an answer: isFallback() marks it
// everywhere, and the health watch probes for it.

export interface NbSource {
  chunk_id: string;
  document_id: string;
  document_title?: string;
  text: string;
  score?: number;
  start_offset?: number | null;
  end_offset?: number | null;
  metadata?: { page_num?: number | null; timestamp?: number | null; section?: string | null; heading_path?: string | string[] | null };
}

export interface NbCheck {
  sentence_index: number;
  cited_labels: number[];
  score: number;
  supported: boolean;
}

export interface NbAnswer {
  answer: string;
  sources: NbSource[];
  model_used: string | null;
  chunks_used?: number;
  conversation_id?: string | null;
  citation_checks?: NbCheck[] | null;
}

export interface NbDoc {
  id: string;
  title: string;
  source_type: string;
  source_url?: string | null;
  status: string;
  error_message?: string | null;
  updated_at?: string;
}

export interface Evidence {
  label: number;
  docId: string;
  title: string;
  chunkId: string;
  excerpt: string;
  start?: number;
  end?: number;
  page?: number;
  /** Seconds into a video or recording */
  timestamp?: number;
  section?: string;
  /** The source's own address (a web page or YouTube video) */
  url?: string;
  /** Where to open it: HQ's passage page, or the video at the cited moment */
  link: string;
}

export type ClaimRole = "source" | "scripture" | "commentary" | "application";
export type ReviewStatus = "unreviewed" | "approved" | "needs-work" | "rejected";

export interface Claim {
  text: string;
  labels: number[];
  evidence: Evidence[];
  /** OpenNotebookLM's support check for the sentence; null when it wasn't checked */
  supported: boolean | null;
  role: ClaimRole;
  status: ReviewStatus;
}

export const isFallback = (a: Pick<NbAnswer, "model_used">) => !a.model_used || a.model_used === "fallback";
export const FALLBACK_NOTE = "⚠️ The notebook's model didn't answer: these are source excerpts only (model_used: fallback). Check Ollama and OLLAMA_MODEL in the opennotebook install.";

const SOURCE_LABEL = /\[Source\s+(\d+)(?::[^\]\r\n]*)?\]/gi;
// The same sentence boundaries as OpenNotebookLM's citation_support.py, so sentence numbers
// line up with its citation_checks
const SENTENCE_END = /(?<!\d)[.!?。！？]+(?:\s*\[Source\s+\d+\])*|\n+/gi;

/** The answer's sentences, numbered as OpenNotebookLM numbers them, with their source labels. */
export function sentences(answer: string, sourceCount: number): { index: number; text: string; labels: number[] }[] {
  const out: { index: number; text: string; labels: number[] }[] = [];
  // Link destinations are hidden in Markdown, so their punctuation mustn't end a sentence
  const boundaryText = answer.replace(/\]\(([^)\s]+)\)/g, (m) => `](${" ".repeat(m.length - 3)})`);
  const take = (raw: string, index: number) => {
    const labels = [...new Set([...raw.matchAll(SOURCE_LABEL)].map((m) => Number(m[1])).filter((n) => n >= 1 && n <= sourceCount))];
    const text = raw.replace(SOURCE_LABEL, "").replace(/\s+([.!?,;:])/g, "$1").replace(/\s+/g, " ").trim();
    if (text) out.push({ index, text, labels });
  };
  let start = 0;
  let index = 0;
  for (const m of boundaryText.matchAll(SENTENCE_END)) {
    const end = (m.index ?? 0) + m[0].length;
    const raw = answer.slice(start, end);
    if (raw.trim()) {
      take(raw, index);
      index++;
    }
    start = end;
  }
  if (answer.slice(start).trim()) take(answer.slice(start), index);
  return out;
}

/** A YouTube (or any video page) address at a moment, in whole seconds. */
export function videoAt(url: string, seconds: number): string {
  const t = Math.max(0, Math.floor(seconds));
  try {
    const u = new URL(url);
    if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(u.hostname)) {
      u.searchParams.set("t", `${t}s`);
      return u.toString();
    }
    u.hash = `t=${t}`;
    return u.toString();
  } catch {
    return url;
  }
}

export const clock = (s: number) => `${Math.floor(s / 3600) ? `${Math.floor(s / 3600)}:` : ""}${String(Math.floor((s % 3600) / 60)).padStart(Math.floor(s / 3600) ? 2 : 1, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** Evidence for each source label (1-based, as the answer cites them). */
export function evidenceOf(a: NbAnswer, docs: Map<string, Pick<NbDoc, "title" | "source_url">>, passageLink: (e: Omit<Evidence, "link">) => string): Evidence[] {
  return a.sources.map((s, i) => {
    const d = docs.get(s.document_id);
    const timestamp = typeof s.metadata?.timestamp === "number" ? s.metadata.timestamp : undefined;
    const e: Omit<Evidence, "link"> = {
      label: i + 1,
      docId: s.document_id,
      title: d?.title || s.document_title || "Source",
      chunkId: s.chunk_id,
      excerpt: s.text.trim(),
      ...(typeof s.start_offset === "number" ? { start: s.start_offset } : {}),
      ...(typeof s.end_offset === "number" ? { end: s.end_offset } : {}),
      ...(typeof s.metadata?.page_num === "number" ? { page: s.metadata.page_num } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(s.metadata?.section ? { section: s.metadata.section } : {}),
      ...(d?.source_url ? { url: d.source_url } : {}),
    };
    return { ...e, link: e.url && timestamp !== undefined ? videoAt(e.url, timestamp) : passageLink(e) };
  });
}

/** Where a piece of evidence is, in words: "Title, p. 4", "Title at 3:21", "Title, §Heading". */
export function whereIs(e: Pick<Evidence, "title" | "page" | "timestamp" | "section">): string {
  return [e.title, e.page !== undefined ? `p. ${e.page}` : "", e.timestamp !== undefined ? `at ${clock(e.timestamp)}` : "", e.section ? `§ ${e.section}` : ""].filter(Boolean).join(", ");
}

/** Every sentence of the answer as a claim with its evidence; sentences citing nothing are the author's own application. */
export function claimsOf(a: NbAnswer, evidence: Evidence[]): Claim[] {
  const checks = new Map((a.citation_checks ?? []).map((c) => [c.sentence_index, c]));
  return sentences(a.answer, a.sources.length).map((s) => ({
    text: s.text,
    labels: s.labels,
    evidence: s.labels.map((n) => evidence[n - 1]).filter(Boolean),
    supported: s.labels.length ? (checks.get(s.index)?.supported ?? null) : null,
    role: s.labels.length ? "source" : "application",
    status: "unreviewed",
  }));
}

/** An answer for a card: the text with [n] links to the passages, then the sources, and the fallback warning if it applies. */
export function answerMarkdown(a: NbAnswer, evidence: Evidence[]): string {
  const text = a.answer.replace(SOURCE_LABEL, (_m, n: string) => {
    const e = evidence[Number(n) - 1];
    return e ? `[[${n}]](${e.link})` : "";
  });
  const cited = [...new Set([...a.answer.matchAll(SOURCE_LABEL)].map((m) => Number(m[1])))].map((n) => evidence[n - 1]).filter(Boolean);
  const list = cited.map((e) => `${e.label}. [${whereIs(e)}](${e.link}): “${e.excerpt.replace(/\s+/g, " ").slice(0, 220)}${e.excerpt.length > 220 ? "…" : ""}”`).join("\n");
  return `${isFallback(a) ? `${FALLBACK_NOTE}\n\n` : ""}${text.trim()}${list ? `\n\nSources:\n${list}` : ""}`;
}

/** A note's status and date from its front matter or first lines (status: approved, date: 2026-11-30). */
export function noteFacts(text: string): { status?: string; date?: string } {
  const head = text.slice(0, 2000);
  const front = /^---\n([\s\S]*?)\n---/.exec(head)?.[1] ?? head.split("\n").slice(0, 12).join("\n");
  const status = /^\s*status\s*:\s*["']?([A-Za-z -]{2,30})["']?\s*$/im.exec(front)?.[1]?.trim().toLowerCase();
  const date = /^\s*(?:updated|modified|date|decided)\s*:\s*["']?(\d{4}-\d{2}-\d{2})/im.exec(front)?.[1];
  return { ...(status ? { status } : {}), ...(date ? { date } : {}) };
}

const DECIDED = /^(approved|decided|final|accepted|done|agreed)$/;
const PROPOSED = /^(draft|proposed|proposal|idea|open|review|wip)$/;

/** Decision questions: a draft newer than the latest approved note may be proposing a change. */
export function newerDrafts(notes: { title: string; status?: string; date?: string }[]): { approved?: { title: string; date?: string }; drafts: { title: string; date?: string }[] } {
  const approved = notes.filter((n) => n.status && DECIDED.test(n.status)).sort((x, y) => (y.date ?? "").localeCompare(x.date ?? ""))[0];
  const drafts = notes.filter((n) => n.status && PROPOSED.test(n.status) && (!approved?.date || (n.date ?? "") > approved.date));
  return { ...(approved ? { approved: { title: approved.title, date: approved.date } } : {}), drafts: drafts.map((d) => ({ title: d.title, date: d.date })) };
}

/** Where a cited passage is in the source text: the offsets when they fit, else the excerpt's own words. */
export function findSpan(content: string, s: number | undefined, e: number | undefined, q: string): [number, number] | null {
  const norm = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();
  const want = norm(q).slice(0, 60);
  if (s !== undefined && e !== undefined && s >= 0 && e > s && e <= content.length && (!want || norm(content.slice(s, e)).includes(want.slice(0, 30)))) return [s, e];
  if (!want) return null;
  // Whitespace may differ between the excerpt and the source: match on words
  const words = want.split(" ").filter(Boolean).slice(0, 8).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const m = new RegExp(words.join("\\s+"), "i").exec(content);
  return m ? [m.index, Math.min(content.length, m.index + Math.max(q.length, m[0].length))] : null;
}

type Fetch = typeof fetch;

export class Notebook {
  constructor(
    readonly base: string,
    private readonly key: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  private async req<T>(path: string, init: { method?: string; body?: unknown } = {}, timeoutMs = 60_000): Promise<T> {
    let r: Response;
    try {
      r = await this.fetchImpl(`${this.base}${path}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new Error(`OpenNotebookLM isn't answering at ${this.base} (start it: hq/setup.sh in the opennotebook repo): ${e instanceof Error ? e.message : String(e)}`);
    }
    const text = await r.text();
    let data: unknown = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { detail: text.slice(0, 200) };
    }
    if (!r.ok) {
      const detail = (data as { detail?: unknown }).detail;
      throw new Error(`OpenNotebookLM ${path}: ${r.status} ${typeof detail === "string" ? detail : JSON.stringify(detail ?? data).slice(0, 200)}`);
    }
    return data as T;
  }

  async ready(): Promise<boolean> {
    try {
      const r = await this.fetchImpl(`${this.base}/readyz`, { signal: AbortSignal.timeout(5000) });
      return r.ok;
    } catch {
      return false;
    }
  }

  async project(name: string, description = ""): Promise<string> {
    const list = await this.req<{ projects: { id: string; name: string }[] }>("/api/projects?per_page=100");
    const found = list.projects.find((p) => p.name === name);
    if (found) return found.id;
    return (await this.req<{ id: string }>("/api/projects", { body: { name, description } })).id;
  }

  async documents(project: string): Promise<NbDoc[]> {
    return this.req<NbDoc[]>(`/api/projects/${project}/documents`);
  }

  async doc(id: string): Promise<NbDoc> {
    return this.req<NbDoc>(`/api/docs/${id}`);
  }

  async content(id: string): Promise<string> {
    return (await this.req<{ content: string }>(`/api/docs/${id}/content`)).content ?? "";
  }

  async addText(project: string, title: string, text: string): Promise<string> {
    return (await this.req<{ doc_id: string }>(`/api/projects/${project}/upload-text`, { body: { title: title.slice(0, 200), text } })).doc_id;
  }

  async addYouTube(project: string, url: string, title?: string): Promise<string> {
    return (await this.req<{ doc_id: string }>(`/api/projects/${project}/upload-youtube`, { body: { youtube_url: url, ...(title ? { title } : {}) } })).doc_id;
  }

  /** Waits until the source is ready or failed; returns the last status. */
  async waitReady(id: string, ms = 10 * 60_000, pollMs = 3000): Promise<{ status: string; error_message?: string | null }> {
    const until = Date.now() + ms;
    for (;;) {
      const s = await this.req<{ status: string; error_message?: string | null }>(`/api/docs/${id}/status`);
      if (s.status === "ready" || s.status === "error" || Date.now() > until) return s;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  async ask(project: string, query: string, opts: { documentIds?: string[]; topK?: number; temperature?: number } = {}): Promise<NbAnswer> {
    return this.req<NbAnswer>(
      "/api/query",
      { body: { query, project_id: project, ...(opts.documentIds?.length ? { document_ids: opts.documentIds } : {}), ...(opts.topK ? { top_k: opts.topK } : {}), temperature: opts.temperature ?? 0.3 } },
      10 * 60_000,
    );
  }

  /** The titles and addresses of the documents an answer cites, for its evidence. */
  async docsOf(a: NbAnswer): Promise<Map<string, NbDoc>> {
    const ids = [...new Set(a.sources.map((s) => s.document_id))];
    const docs = await Promise.all(ids.map((id) => this.doc(id).catch(() => null)));
    return new Map(docs.filter((d): d is NbDoc => Boolean(d)).map((d) => [d.id, d]));
  }

  /** A real question through the model, in the "HQ setup check" project: false when the answer is the excerpts-only fallback. */
  async modelAnswers(): Promise<{ ok: boolean; model?: string | null }> {
    const p = await this.project("HQ setup check", "Checks that answers come from the model, not the excerpts-only fallback.");
    if (!(await this.documents(p)).some((d) => d.status === "ready")) {
      const id = await this.addText(p, "Setup check", "Mission Control setup check. The lighthouse keeper on Inis Mor paints the door blue every spring, and the code word for this check is SEAGLASS-42.");
      await this.waitReady(id, 3 * 60_000);
    }
    const a = await this.ask(p, "What is the code word for the setup check? Answer in one sentence.", { temperature: 0 });
    return { ok: !isFallback(a), model: a.model_used };
  }
}
