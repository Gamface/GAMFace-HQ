// What HQ does with OpenNotebookLM (see notebook.ts for the evidence model):
//  - researchPack: a book chapter's claims, each with its supporting excerpt and location
//  - watchVideo: "watch this for me": three separate answers about a video, with timestamps
//  - askVault: decision questions answered from the vault with note dates and status
//  - notebookTools: the notebook.* tools for Jarvis

import { createHash, randomBytes } from "node:crypto";
import { Notebook, answerMarkdown, claimsOf, evidenceOf, isFallback, newerDrafts, noteFacts, FALLBACK_NOTE, type Claim, type ClaimRole, type Evidence, type NbAnswer } from "./notebook";
import type { LocalToolServer } from "./tools";

export type PassageLink = (e: Omit<Evidence, "link">) => string;

export interface ResearchPack {
  id: string;
  at: number;
  question: string;
  modelUsed: string | null;
  /** The model didn't answer: the claims are raw excerpts */
  fallback: boolean;
  claims: Claim[];
}

const BIBLE =
  /\b(bible|scripture|genesis|exodus|leviticus|numbers|deuteronomy|joshua|judges|ruth|samuel|kings|chronicles|ezra|nehemiah|esther|job|psalms?|proverbs|ecclesiastes|song of (songs|solomon)|isaiah|jeremiah|lamentations|ezekiel|daniel|hosea|joel|amos|obadiah|jonah|micah|nahum|habakkuk|zephaniah|haggai|zechariah|malachi|matthew|mark|luke|john|acts|romans|corinthians|galatians|ephesians|philippians|colossians|thessalonians|timothy|titus|philemon|hebrews|james|peter|jude|revelation)\b/i;
const COMMENTARY = /\b(commentary|commentaries|sermon|exposition|study (notes|bible notes)|devotional|homily)\b/i;

/** A cited claim's kind from its sources' titles: scripture, commentary, or plain source. */
export function roleOf(c: Claim): ClaimRole {
  if (!c.evidence.length) return "application";
  // A commentary's title often names a book of the Bible ("Matthew Henry's Commentary"), so it's checked first
  const commentary = (t: string) => COMMENTARY.test(t);
  if (c.evidence.some((e) => !commentary(e.title) && BIBLE.test(e.title))) return "scripture";
  if (c.evidence.some((e) => commentary(e.title))) return "commentary";
  return "source";
}

export async function cited(nb: Notebook, a: NbAnswer, link: PassageLink): Promise<{ evidence: Evidence[]; markdown: string }> {
  const docs = await nb.docsOf(a);
  const evidence = evidenceOf(a, docs, link);
  return { evidence, markdown: answerMarkdown(a, evidence) };
}

/** A chapter's research pack: what the sources support, and what's the author's own application. */
export async function researchPack(nb: Notebook, project: string, ch: { book: string; title: string; beats: string; note?: string }, link: PassageLink): Promise<ResearchPack> {
  const question =
    `For the chapter "${ch.title}" of the book "${ch.book}": ${ch.beats}${ch.note ? `\nAuthor's note: ${ch.note}` : ""}\n\n` +
    "List the specific claims this chapter can make from the sources, one sentence each, each with its source label. " +
    "Quote or closely follow the source; don't merge separate sources into one claim. " +
    "Then add, as separate sentences with no source labels, any application or interpretation that goes beyond what the sources say.";
  const a = await nb.ask(project, question, { topK: 10, temperature: 0.2 });
  const { evidence } = await cited(nb, a, link);
  const claims = claimsOf(a, evidence).map((c) => ({ ...c, role: roleOf(c) }));
  return { id: randomBytes(4).toString("hex"), at: Date.now(), question, modelUsed: a.model_used, fallback: isFallback(a), claims };
}

/** The pack as the writer sees it: sourced claims with their excerpts, application kept separate. */
export function packForWriter(p: ResearchPack, budget = 6000): string {
  const keep = p.claims.filter((c) => c.status !== "rejected");
  if (!keep.length) return "";
  const lines: string[] = [];
  let used = 0;
  for (const c of keep) {
    const ev = c.evidence.map((e) => `“${e.excerpt.replace(/\s+/g, " ").slice(0, 300)}” (${e.title}${e.page !== undefined ? `, p. ${e.page}` : ""})`).join("; ");
    const line = c.role === "application" ? `- [application: the author's own] ${c.text}` : `- [${c.role}] ${c.text}${ev ? `\n  Evidence: ${ev}` : ""}${c.status === "needs-work" ? " (flagged: needs work, use with care)" : ""}`;
    if (used + line.length > budget) break;
    lines.push(line);
    used += line.length;
  }
  return (
    "RESEARCH PACK FOR THIS CHAPTER (reviewed by the author; each claim with the passage that supports it):\n" +
    lines.join("\n") +
    "\nUse these. Keep every sourced claim faithful to its evidence, and keep the difference between what the sources say (scripture, commentary, sources) and the author's own application clear in the prose. Don't add facts or quotes that aren't here."
  );
}

export const capabilitiesHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);

/** "Watch this for me": three separate answers about a video, citing its moments. */
export async function watchVideo(nb: Notebook, a: { url?: string; transcript?: string; title?: string }, capabilities: string, link: PassageLink): Promise<{ text: string; imported: boolean }> {
  const p = await nb.project("HQ ideas", "Videos and links Jarvis has watched for HQ, and what HQ can already do.");
  // What HQ can do, as a source of its own, so "does HQ already support this?" is answered with citations
  const capsTitle = `HQ capabilities ${capabilitiesHash(capabilities)}`;
  const docs = await nb.documents(p);
  let caps = docs.find((d) => d.title === capsTitle && d.status === "ready")?.id;
  if (!caps) {
    caps = await nb.addText(p, capsTitle, capabilities);
    await nb.waitReady(caps, 5 * 60_000);
  }
  let video: string;
  if (a.transcript?.trim()) video = await nb.addText(p, a.title || (a.url ? `Transcript: ${a.url}` : "Pasted transcript"), a.transcript.slice(0, 200_000));
  else if (a.url) video = await nb.addYouTube(p, a.url, a.title);
  else return { text: "Give a YouTube link (or paste the transcript).", imported: false };
  const st = await nb.waitReady(video, 15 * 60_000);
  if (st.status !== "ready") {
    return {
      imported: false,
      text: `I couldn't import ${a.url ?? "the transcript"}: ${st.status}${st.error_message ? ` (${st.error_message})` : ""}. Paste the transcript (on YouTube: …more → Show transcript, copy it) and I'll use that instead: notebook.watch_video with url and transcript.`,
    };
  }
  const both = [video, caps];
  const [claims, support, test] = await Promise.all([
    nb.ask(p, "What does the creator claim or recommend? List the main claims, each with its source label, in the order they come up.", { documentIds: [video], topK: 10 }),
    nb.ask(p, "Which of the creator's ideas, tools or techniques does HQ already support, according to the HQ capabilities source, and which would be new to HQ? Be specific and cite both.", { documentIds: both, topK: 10 }),
    nb.ask(
      p,
      "Propose ONE small, concrete test on GAMFace16 (Windows 11, AMD RX 9060 XT 16 GB, Ollama, ComfyUI, Docker) that would show whether the creator's idea helps HQ: what to run, what to measure, and what result counts as a win. Cite what it rests on.",
      { documentIds: both, topK: 8 },
    ),
  ]);
  const parts = await Promise.all([claims, support, test].map((x) => cited(nb, x, link)));
  const fallback = [claims, support, test].some(isFallback);
  return {
    imported: true,
    text:
      (fallback ? `${FALLBACK_NOTE}\n\n` : "") +
      `## What the creator claims\n\n${parts[0].markdown.replace(FALLBACK_NOTE, "").trim()}\n\n` +
      `## What HQ already supports\n\n${parts[1].markdown.replace(FALLBACK_NOTE, "").trim()}\n\n` +
      `## One small test\n\n${parts[2].markdown.replace(FALLBACK_NOTE, "").trim()}`,
  };
}

/** A decision question answered from the vault, with each cited note's date and status. */
export async function askVault(nb: Notebook, project: string, question: string, link: PassageLink): Promise<string> {
  const a = await nb.ask(
    project,
    `${question}\n\nWhen notes disagree, prefer the most recent note marked approved or decided, give each note's date, and point out any newer draft or proposal that would change the decision.`,
    { topK: 8, temperature: 0.2 },
  );
  const { evidence, markdown } = await cited(nb, a, link);
  const noteIds = [...new Set(evidence.map((e) => e.docId))];
  const notes = await Promise.all(
    noteIds.map(async (id) => {
      const e = evidence.find((x) => x.docId === id)!;
      const facts = noteFacts(await nb.content(id).catch(() => ""));
      return { title: e.title, link: e.link, ...facts };
    }),
  );
  const flags = newerDrafts(notes);
  const list = notes.map((n) => `- [${n.title}](${n.link})${n.status ? ` — ${n.status}` : ""}${n.date ? `, ${n.date}` : ""}`).join("\n");
  const warn = flags.drafts.length
    ? `\n\n⚠️ Newer draft${flags.drafts.length > 1 ? "s" : ""} than the latest approved note${flags.approved ? ` (“${flags.approved.title}”${flags.approved.date ? `, ${flags.approved.date}` : ""})` : ""}: ${flags.drafts.map((d) => `“${d.title}”${d.date ? ` (${d.date})` : ""}`).join(", ")}. The decision may be about to change.`
    : "";
  return `${markdown}${list ? `\n\nNotes cited:\n${list}` : ""}${warn}`;
}

export function notebookTools(deps: { nb: Notebook; link: PassageLink; capabilities: () => string | Promise<string>; vaultProject?: string }): LocalToolServer {
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  return {
    name: "notebook",
    description: "OpenNotebookLM: answers grounded in sources with citations that open at the exact passage. Watches videos for HQ, and answers questions from the vault with note dates and status",
    notes:
      "notebook.watch_video for a YouTube link the user wants checked against HQ (or a pasted transcript). notebook.ask_vault for questions about what the user decided or wrote down. " +
      "Keep the [n] links and the Sources list in your answer: they open the cited passage. If an answer says the model didn't answer (fallback), say so plainly.",
    timeoutMs: 40 * 60_000,
    tools: [
      {
        name: "watch_video",
        description: "Watches a YouTube video (or a pasted transcript) for HQ: what the creator claims, what HQ already supports, and one small test to run on GAMFace16, each with links to the cited moments",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", description: "the YouTube link" },
            transcript: { type: "string", description: "the transcript, pasted, when the import fails (optional)" },
            title: { type: "string" },
          },
        },
        readOnly: true,
        run: async (a) => {
          const url = str(a.url, 500);
          if (url && !/^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(url) && !str(a.transcript, 10)) return { text: "That isn't a YouTube link; paste the transcript instead.", isError: true };
          const r = await watchVideo(deps.nb, { url: url || undefined, transcript: str(a.transcript, 200_000) || undefined, title: str(a.title, 200) || undefined }, await deps.capabilities(), deps.link);
          return { text: r.text, isError: false };
        },
      },
      {
        name: "ask_vault",
        description: "Answers a question from the user's vault notes, citing each note with its date and status, and flags a newer draft that proposes changing a decision",
        inputSchema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
        readOnly: true,
        run: async (a) => {
          if (!deps.vaultProject) return { text: "The vault isn't connected to OpenNotebookLM yet (ONLM_VAULT_PROJECT: run hq/setup.sh in the opennotebook repo).", isError: true };
          const q = str(a.question, 2000);
          if (q.length < 5) return { text: "Ask a question", isError: true };
          return { text: await askVault(deps.nb, deps.vaultProject, q, deps.link) };
        },
      },
    ],
  };
}
