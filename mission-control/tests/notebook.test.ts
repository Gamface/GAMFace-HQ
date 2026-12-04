// OpenNotebookLM in HQ: evidence kept with every answer, research packs, "watch this for me",
// "ask your vault", and the excerpts-only fallback never passing as an answer.   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { Notebook, answerMarkdown, claimsOf, evidenceOf, findSpan, isFallback, newerDrafts, noteFacts, sentences, videoAt, type NbAnswer } from "../src/hq/notebook";
import { askVault, packForWriter, researchPack, roleOf, watchVideo } from "../src/hq/notebook-tools";
import { chapterPrompt, newBook, type Book } from "../src/hq/books";

const link = (e: { docId: string; start?: number }) => `http://hq/notebook/passage?doc=${e.docId}${e.start !== undefined ? `&s=${e.start}` : ""}`;

const ANSWER: NbAnswer = {
  answer:
    "Honor begins at home [Source 1]. The command comes with a promise of long life [Source 1][Source 2]. Families today can practise this at the dinner table. Henry reads it as a covenant duty [Source 2: Henry].",
  sources: [
    { chunk_id: "c1", document_id: "d-bible", document_title: "Exodus 20", text: "Honour thy father and thy mother: that thy days may be long upon the land.", start_offset: 120, end_offset: 194, metadata: { page_num: 3 } },
    { chunk_id: "c2", document_id: "d-henry", document_title: "Henry's Commentary", text: "This is a covenant duty with a promise annexed.", start_offset: 40, end_offset: 88, metadata: { section: "Exodus 20:12" } },
  ],
  model_used: "qwen3:14b",
  citation_checks: [
    { sentence_index: 0, cited_labels: [1], score: 0.9, supported: true },
    { sentence_index: 1, cited_labels: [1, 2], score: 0.4, supported: false },
    { sentence_index: 3, cited_labels: [2], score: 0.8, supported: true },
  ],
};
const DOCS = new Map([
  ["d-bible", { title: "Exodus 20 (KJV)", source_url: null }],
  ["d-henry", { title: "Matthew Henry's Commentary", source_url: null }],
]);

test("sentences are numbered as OpenNotebookLM numbers them, so its support checks line up", () => {
  const s = sentences(ANSWER.answer, 2);
  assert.deepEqual(s.map((x) => [x.index, x.labels]), [[0, [1]], [1, [1, 2]], [2, []], [3, [2]]]);
  assert.equal(s[3].text, "Henry reads it as a covenant duty.");
  assert.deepEqual(sentences("See [the guide](https://x.com/a.b?c=1) for more [Source 1]. Done.", 1).map((x) => x.labels), [[1], []], "a link's dots don't end a sentence");
});

test("claims keep their evidence, its location, the support check, and their kind", () => {
  const ev = evidenceOf(ANSWER, DOCS, link);
  assert.equal(ev[0].link, "http://hq/notebook/passage?doc=d-bible&s=120");
  const claims = claimsOf(ANSWER, ev).map((c) => ({ ...c, role: roleOf(c) }));
  assert.deepEqual(
    claims.map((c) => [c.role, c.supported, c.evidence.map((e) => e.title)]),
    [
      ["scripture", true, ["Exodus 20 (KJV)"]],
      ["scripture", false, ["Exodus 20 (KJV)", "Matthew Henry's Commentary"]],
      ["application", null, []],
      ["commentary", true, ["Matthew Henry's Commentary"]],
    ],
  );
  assert.equal(claims[0].evidence[0].page, 3);
  assert.equal(claims[3].evidence[0].section, "Exodus 20:12");
});

test("a video citation opens YouTube at the cited moment", () => {
  const a: NbAnswer = { answer: "Gemini Live can be interrupted [Source 1].", sources: [{ chunk_id: "v1", document_id: "d-vid", text: "you can interrupt it mid-sentence", metadata: { timestamp: 97.6 } }], model_used: "qwen3:14b" };
  const ev = evidenceOf(a, new Map([["d-vid", { title: "Eric Tech: JARVIS", source_url: "https://www.youtube.com/watch?v=VOmHhN6hBoQ" }]]), link);
  assert.equal(ev[0].link, "https://www.youtube.com/watch?v=VOmHhN6hBoQ&t=97s");
  assert.equal(videoAt("https://youtu.be/abc", 5), "https://youtu.be/abc?t=5s");
  assert.match(answerMarkdown(a, ev), /\[\[1\]\]\(https:\/\/www\.youtube\.com\/watch\?v=VOmHhN6hBoQ&t=97s\)[\s\S]*Eric Tech: JARVIS, at 1:37/);
});

test("the excerpts-only fallback is never passed off as an answer", () => {
  const fb = { ...ANSWER, model_used: "fallback" };
  assert.ok(isFallback(fb) && isFallback({ model_used: null }) && !isFallback(ANSWER));
  assert.match(answerMarkdown(fb, evidenceOf(fb, DOCS, link)), /^⚠️ The notebook's model didn't answer/);
});

test("a passage is found by its offsets, or by its words when the source has moved on", () => {
  const content = "Intro text.\n\nHonour thy father   and thy mother: that thy days may be long.";
  const at = content.indexOf("Honour");
  const len = "Honour thy father   and thy mother".length;
  assert.deepEqual(findSpan(content, at, at + len, "Honour thy father and thy mother"), [at, at + len]);
  const moved = findSpan(content, 0, 5, "Honour thy father and thy mother");
  assert.equal(moved?.[0], at, "stale offsets: found by the words, whitespace aside");
  assert.equal(findSpan(content, undefined, undefined, "words that are not there at all"), null);
});

test("note dates and status, and a newer draft against the latest approved decision", () => {
  assert.deepEqual(noteFacts("---\nstatus: Approved\nupdated: 2026-11-30\n---\nGAMFace16 is the GPU worker."), { status: "approved", date: "2026-11-30" });
  const f = newerDrafts([
    { title: "S8 split (old)", status: "approved", date: "2026-11-20" },
    { title: "S8 split", status: "approved", date: "2026-11-30" },
    { title: "Move books to HQ?", status: "draft", date: "2026-12-01" },
    { title: "Old idea", status: "draft", date: "2026-11-01" },
  ]);
  assert.deepEqual(f, { approved: { title: "S8 split", date: "2026-11-30" }, drafts: [{ title: "Move books to HQ?", date: "2026-12-01" }] });
});

/** A fake OpenNotebookLM API. */
function fakeNotebook(opts: { youtube?: "ready" | "error"; answer?: NbAnswer; contents?: Record<string, string> } = {}) {
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  const docs: Record<string, { id: string; title: string; source_type: string; source_url?: string; status: string; error_message?: string }> = {
    "d-bible": { id: "d-bible", title: "Exodus 20 (KJV)", source_type: "text", status: "ready" },
    "d-henry": { id: "d-henry", title: "Matthew Henry's Commentary", source_type: "text", status: "ready" },
  };
  const projects: { id: string; name: string }[] = [];
  let n = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ path: `${init?.method ?? "GET"} ${u.pathname}`, body });
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
    const p = u.pathname;
    if (p === "/api/projects" && init?.method === "POST") {
      const pr = { id: `p${++n}`, name: String(body?.name) };
      projects.push(pr);
      return json(pr);
    }
    if (p === "/api/projects") return json({ projects, total: projects.length, page: 1, per_page: 100 });
    let m = /^\/api\/projects\/([^/]+)\/documents$/.exec(p);
    if (m) return json(Object.values(docs));
    m = /^\/api\/projects\/([^/]+)\/upload-(text|youtube)$/.exec(p);
    if (m) {
      const id = `d${++n}`;
      docs[id] = m[2] === "youtube" ? { id, title: "Video", source_type: "youtube", source_url: String(body?.youtube_url), status: opts.youtube ?? "ready", error_message: opts.youtube === "error" ? "Transcripts are disabled for this video" : undefined } : { id, title: String(body?.title), source_type: "text", status: "ready" };
      return json({ doc_id: id, status: "queued", message: "" });
    }
    m = /^\/api\/docs\/([^/]+)\/status$/.exec(p);
    if (m) return json({ id: m[1], status: docs[m[1]].status, error_message: docs[m[1]].error_message });
    m = /^\/api\/docs\/([^/]+)\/content$/.exec(p);
    if (m) return json({ content: opts.contents?.[m[1]] ?? "" });
    m = /^\/api\/docs\/([^/]+)$/.exec(p);
    if (m) return docs[m[1]] ? json(docs[m[1]]) : json({ detail: "Not found" }, 404);
    if (p === "/api/query") {
      const ids = body?.document_ids as string[] | undefined;
      const vid = ids?.find((id) => docs[id]?.source_type === "youtube");
      if (vid) return json({ answer: `About ${String(body?.query).slice(0, 20)} [Source 1].`, sources: [{ chunk_id: "v", document_id: vid, text: "interrupt it mid-sentence", metadata: { timestamp: 61 } }], model_used: "qwen3:14b" });
      return json(opts.answer ?? ANSWER);
    }
    return json({ detail: "not found" }, 404);
  }) as typeof fetch;
  return { nb: new Notebook("http://onlm", "onlm_test", fetchImpl), calls, docs };
}

test("research pack: claims with evidence, and the writer drafts from it keeping application apart", async () => {
  const { nb, calls } = fakeNotebook();
  const pack = await researchPack(nb, "p-book", { book: "Honor Under One Roof", title: "The Fifth Commandment", beats: "What honouring parents means today." }, link);
  assert.equal(pack.fallback, false);
  assert.deepEqual(pack.claims.map((c) => c.role), ["scripture", "scripture", "application", "commentary"]);
  const q = calls.find((c) => c.path === "POST /api/query")!.body!;
  assert.equal(q.project_id, "p-book");
  assert.match(String(q.query), /The Fifth Commandment[\s\S]*Honor Under One Roof[\s\S]*application or interpretation/);

  pack.claims[1].status = "rejected";
  const block = packForWriter(pack);
  assert.match(block, /\[scripture\] Honor begins at home\.\n  Evidence: “Honour thy father/);
  assert.match(block, /\[application: the author's own\] Families today can practise this at the dinner table\./);
  assert.doesNotMatch(block, /promise of long life/, "a claim left out isn't used");

  const book = newBook({ kind: "ebook", brief: "Honouring parents in a modern family, grounded in scripture.", title: "Honor Under One Roof" }) as Book;
  book.bible = "## Reader promise\nx";
  book.chapters = [{ title: "The Fifth Commandment", beats: "What honouring parents means today.", pack }];
  assert.match(chapterPrompt(book, 0, 30000)[1].content, /RESEARCH PACK FOR THIS CHAPTER[\s\S]*Keep every sourced claim faithful/);
});

test("watch this for me: three separate answers citing the video's moments; a failed import asks for the transcript", async () => {
  const ok = fakeNotebook();
  const r = await watchVideo(ok.nb, { url: "https://www.youtube.com/watch?v=VOmHhN6hBoQ" }, "HQ can do Live talk.", link);
  assert.equal(r.imported, true);
  assert.match(r.text, /## What the creator claims[\s\S]*## What HQ already supports[\s\S]*## One small test/);
  assert.match(r.text, /watch\?v=VOmHhN6hBoQ&t=61s/);
  const queries = ok.calls.filter((c) => c.path === "POST /api/query").map((c) => c.body!);
  assert.equal(queries.length, 3);
  assert.equal((queries[0].document_ids as string[]).length, 1, "what the creator claims: the video only");
  assert.equal((queries[1].document_ids as string[]).length, 2, "what HQ supports: the video and HQ's capabilities");
  // The capabilities source is reused while HQ's capabilities are the same
  await watchVideo(ok.nb, { url: "https://www.youtube.com/watch?v=other" }, "HQ can do Live talk.", link);
  assert.equal(ok.calls.filter((c) => c.path.endsWith("/upload-text")).length, 1);

  const bad = fakeNotebook({ youtube: "error" });
  const r2 = await watchVideo(bad.nb, { url: "https://www.youtube.com/watch?v=x" }, "caps", link);
  assert.equal(r2.imported, false);
  assert.match(r2.text, /couldn't import[\s\S]*Transcripts are disabled[\s\S]*Paste the transcript/);
  assert.equal(bad.calls.filter((c) => c.path === "POST /api/query").length, 0);
  const pasted = await watchVideo(bad.nb, { url: "https://www.youtube.com/watch?v=x", transcript: "So today I built JARVIS..." }, "caps", link);
  assert.equal(pasted.imported, true);
});

test("ask your vault: cited notes with status and date, and a newer draft flagged", async () => {
  const a: NbAnswer = {
    answer: "GAMFace16 is the GPU worker and the S8 keeps books [Source 1]. A newer note proposes moving books [Source 2].",
    sources: [
      { chunk_id: "a", document_id: "d-bible", text: "GAMFace16 is the GPU worker" },
      { chunk_id: "b", document_id: "d-henry", text: "Proposal: move books to HQ" },
    ],
    model_used: "qwen3:14b",
  };
  const { nb } = fakeNotebook({ answer: a, contents: { "d-bible": "---\nstatus: approved\ndate: 2026-11-30\n---\n...", "d-henry": "---\nstatus: draft\ndate: 2026-12-01\n---\n..." } });
  const out = await askVault(nb, "p-vault", "What did I decide about the S8 split?", link);
  assert.match(out, /Notes cited:\n- \[Exodus 20 \(KJV\)\]\(http:\/\/hq\/notebook\/passage\?doc=d-bible\) — approved, 2026-11-30/);
  assert.match(out, /⚠️ Newer draft than the latest approved note \(“Exodus 20 \(KJV\)”, 2026-11-30\): “Matthew Henry's Commentary” \(2026-12-01\)/);
});
