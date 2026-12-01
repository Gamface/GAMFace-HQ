import { useCallback, useEffect, useState } from "react";
import { getJson, send } from "../api";

// The audiobook half of the Studio page: a book (TXT, Markdown, HTML, EPUB, PDF or Word) read
// aloud by Kokoro in the voice service, one MP3 per chapter. Book files are uploaded into the
// studio's "books" media folder; the finished MP3s show in the Jobs list and All outputs.

interface MediaFolder {
  folder: string;
  files: { name: string; path: string; bytes: number }[];
}

interface Preview {
  title: string;
  author: string;
  words: number;
  minutes: number;
  chapters: { index: number; title: string; words: number; minutes: number }[];
}

const VOICES: [string, string][] = [
  ["af_heart", "Heart (US, female)"],
  ["af_bella", "Bella (US, female)"],
  ["af_nicole", "Nicole (US, female, soft)"],
  ["am_michael", "Michael (US, male)"],
  ["am_adam", "Adam (US, male)"],
  ["bf_emma", "Emma (UK, female)"],
  ["bm_george", "George (UK, male)"],
  ["bm_lewis", "Lewis (UK, male)"],
];
const BOOK = /\.(txt|md|markdown|html?|xhtml|epub|pdf|docx)$/i;
const FOLDER = "books";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^\d+ /, "").replace(/^\{"error":"(.*)"\}$/, "$1");
const input = "w-full bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-sm text-slate-200 focus:outline-none focus:border-cyan-500";
const btn = "px-3 py-1.5 rounded text-xs font-medium disabled:opacity-50";
const primary = `${btn} bg-cyan-600 hover:bg-cyan-500 text-white`;
const quiet = `${btn} border border-slate-700 text-slate-300 hover:bg-slate-800`;
const length = (min: number) => (min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`);

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block text-xs text-slate-400">
      {label}
      <div className="mt-1">{children}</div>
    </label>
  );
}

export default function AudiobookStudio({ voice, onJob }: { voice: boolean; onJob: () => void }) {
  const [books, setBooks] = useState<{ name: string; path: string }[]>([]);
  const [source, setSource] = useState<"file" | "text">("file");
  const [book, setBook] = useState("");
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [narrator, setNarrator] = useState("bm_george");
  const [speed, setSpeed] = useState(1);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const loadBooks = useCallback(() => {
    getJson<{ media: MediaFolder[] }>("/api/studio/media")
      .then((r) => setBooks(r.media.flatMap((m) => m.files.filter((f) => BOOK.test(f.name)).map((f) => ({ name: m.folder === FOLDER ? f.name : `${m.folder}/${f.name}`, path: f.path })))))
      .catch(() => {});
  }, []);
  useEffect(loadBooks, [loadBooks]);

  // A new book or text needs a new look at its chapters
  useEffect(() => {
    setPreview(null);
    setPicked(new Set());
  }, [book, text, source]);

  const what = () => (source === "file" ? { book } : { text });

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setMsg(null);
    if (!BOOK.test(file.name)) return setMsg(`${file.name}: use a TXT, Markdown, HTML, EPUB, PDF or Word (.docx) file`);
    if (file.size > 200 * 1024 * 1024) return setMsg(`${file.name} is over 200 MB`);
    setBusy(true);
    setMsg(`Uploading ${file.name}…`);
    try {
      const data = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.onerror = () => reject(new Error(`Couldn't read ${file.name}`));
        r.readAsDataURL(file);
      });
      const saved = await send<{ path: string }>("POST", "/api/studio/media", { folder: FOLDER, filename: file.name, data });
      loadBooks();
      setSource("file");
      setBook(saved.path);
      setTitle("");
      setAuthor("");
      setMsg(null);
    } catch (e) {
      setMsg(`${file.name}: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const look = async () => {
    setBusy(true);
    setMsg("Finding the chapters…");
    try {
      const p = await send<Preview>("POST", "/api/studio/audiobook/preview", { ...what(), speed });
      setPreview(p);
      setPicked(new Set(p.chapters.map((c) => c.index)));
      setTitle((t) => t || p.title);
      setAuthor((a) => a || p.author);
      setMsg(null);
    } catch (e) {
      setMsg(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const go = async () => {
    if (!preview) return;
    setBusy(true);
    setMsg(null);
    try {
      const all = picked.size === preview.chapters.length;
      await send("POST", "/api/studio/jobs", { type: "audiobook", ...what(), title: title.trim() || undefined, author: author.trim() || undefined, voice: narrator, speed, chapters: all ? undefined : [...picked].sort((a, b) => a - b) });
      setMsg("Started: it's in the Jobs list below, with each chapter's MP3 as it's finished.");
      onJob();
    } catch (e) {
      setMsg(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const chosen = preview?.chapters.filter((c) => picked.has(c.index)) ?? [];
  const minutes = Math.round(chosen.reduce((n, c) => n + c.words, 0) / 155 / speed);
  const ready = source === "file" ? Boolean(book) : text.trim().length >= 20;
  const toggle = (i: number) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(i)) n.delete(i);
      else n.add(i);
      return n;
    });

  return (
    <div className="space-y-5">
      <p className="text-xs text-slate-400">Kokoro reads your book aloud: one MP3 per chapter, tagged for audiobook players (title, author, track number), plus a playlist. Chapters come from the book's table of contents, Word headings, PDF bookmarks, or lines like “Chapter 3”.</p>
      {!voice && <p className="text-xs text-amber-300">This needs the voice service (Kokoro): docker compose up -d voice.</p>}

      <section className="rounded border border-slate-800 p-3 space-y-3 max-w-3xl">
        <div className="flex gap-1.5" role="tablist" aria-label="Book from">
          {(["file", "text"] as const).map((k) => (
            <button key={k} role="tab" aria-selected={source === k} onClick={() => setSource(k)} className={`${btn} border ${source === k ? "border-cyan-600 bg-cyan-950 text-cyan-300" : "border-slate-700 text-slate-400 hover:bg-slate-800"}`}>
              {k === "file" ? "A book file" : "Paste text"}
            </button>
          ))}
        </div>
        {source === "file" ? (
          <div className="flex flex-wrap items-center gap-2">
            <select value={book} onChange={(e) => setBook(e.target.value)} className={`${input} sm:w-80`} aria-label="Book">
              <option value="">{books.length ? "Pick a book…" : "No books yet: upload one"}</option>
              {books.map((b) => (
                <option key={b.path} value={b.path}>
                  {b.name}
                </option>
              ))}
            </select>
            <label className={`${quiet} cursor-pointer`}>
              Upload a book
              <input type="file" accept=".txt,.md,.markdown,.html,.htm,.xhtml,.epub,.pdf,.docx" className="hidden" disabled={busy} onChange={(e) => void upload(e.target.files?.[0])} />
            </label>
            <span className="text-[11px] text-slate-500">TXT, Markdown, HTML, EPUB, PDF (with text, not scanned) or Word .docx. DRM-protected ebooks can't be read.</span>
          </div>
        ) : (
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={8} className={input} placeholder={"Chapter 1\nThe Beginning\n\nIt was a bright cold day…\n\nChapter 2\n\n…"} />
        )}
        <button disabled={busy || !ready} onClick={() => void look()} className={quiet}>
          Find the chapters
        </button>
      </section>

      {preview && (
        <section className="space-y-3 max-w-3xl">
          <div className="grid sm:grid-cols-2 gap-3">
            <Field label="Title">
              <input value={title} onChange={(e) => setTitle(e.target.value)} className={input} />
            </Field>
            <Field label="Author">
              <input value={author} onChange={(e) => setAuthor(e.target.value)} className={input} />
            </Field>
            <Field label="Narrator">
              <select value={narrator} onChange={(e) => setNarrator(e.target.value)} className={input}>
                {VOICES.map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={`Speed: ${speed.toFixed(2)}×`}>
              <input type="range" min={0.7} max={1.4} step={0.05} value={speed} onChange={(e) => setSpeed(Number(e.target.value))} className="w-full" />
            </Field>
          </div>

          <div className="rounded border border-slate-800">
            <div className="flex items-center gap-2 px-3 py-2 border-b border-slate-800 text-xs text-slate-300">
              <span className="flex-1">
                {preview.chapters.length} chapter{preview.chapters.length === 1 ? "" : "s"} · {preview.words.toLocaleString()} words
              </span>
              <button onClick={() => setPicked(new Set(preview.chapters.map((c) => c.index)))} className="text-[11px] text-cyan-400 hover:text-cyan-300">
                All
              </button>
              <button onClick={() => setPicked(new Set())} className="text-[11px] text-cyan-400 hover:text-cyan-300">
                None
              </button>
            </div>
            <ul className="max-h-72 overflow-y-auto divide-y divide-slate-800/70">
              {preview.chapters.map((c) => (
                <li key={c.index}>
                  <label className="flex items-center gap-2 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-900 cursor-pointer">
                    <input type="checkbox" checked={picked.has(c.index)} onChange={() => toggle(c.index)} />
                    <span className="text-slate-500 w-6 text-right">{c.index + 1}</span>
                    <span className="flex-1 truncate">{c.title}</span>
                    <span className="text-[11px] text-slate-500">{c.words.toLocaleString()} words · ~{length(Math.max(1, Math.round(c.words / 155 / speed)))}</span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
          <p className="text-[11px] text-slate-500">If the chapters look wrong (one huge chapter, or dozens of tiny ones), the book has no clear headings: paste the text with a line like “Chapter 1” before each chapter.</p>
        </section>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button disabled={busy || !preview || !chosen.length || !voice} onClick={() => void go()} className={primary}>
          {preview && chosen.length ? `Make the audiobook (${chosen.length} chapter${chosen.length === 1 ? "" : "s"}, ~${length(Math.max(1, minutes))})` : "Make the audiobook"}
        </button>
        {msg && <p className="text-xs text-slate-400">{msg}</p>}
      </div>
    </div>
  );
}
