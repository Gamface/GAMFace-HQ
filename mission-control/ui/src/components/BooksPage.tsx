import { useCallback, useEffect, useRef, useState } from "react";
import { fileUrl, getJson, imageUrl, send, uploadImage } from "../api";
import { HARNESS_URL } from "../config";
import { useProjects } from "../project";
import { KIND_LABEL, KdpPanel, ListingPanel, SourcePicker, SourcesPanel, addSource, btn, errText, input, num, pendingName, primary, quiet, trimLabel } from "./BookParts";
import type { Book, Chapter, Kind, PendingSource, Stage } from "./BookParts";
import BookResearch from "./BookResearch";
import type { Concept } from "./BookResearch";

// Books: novels, nonfiction ebooks, children's picture books and puzzle books, written from
// a brief or repurposed from your own content. The Writer plans, waits for you to approve
// the outline, then writes (and illustrates) one step at a time between cards. Download as
// EPUB, Markdown, a print PDF, or KDP paperback files with a listing kit.

interface Summary {
  id: string;
  title: string;
  kind: Kind;
  brief: string;
  stage: Stage;
  paused?: boolean;
  error?: string;
  words: number;
  target: number;
  written: number;
  chapterTotal: number;
  running: string | null;
}

interface ListReply {
  books: Summary[];
  writer: string;
  pdf: boolean;
  pictures: boolean;
  voice: boolean;
  trims: string[];
  vault?: boolean;
}

function stageText(b: { stage: Stage; paused?: boolean; running?: unknown; error?: string }): { text: string; tone: string } {
  if (b.running) return { text: "Working now", tone: "bg-cyan-950 text-cyan-300 border-cyan-800" };
  if (b.paused && b.stage !== "done") return { text: b.error ? "Paused (error)" : "Paused", tone: "bg-amber-950 text-amber-300 border-amber-800" };
  return {
    planning: { text: "Planning", tone: "bg-slate-800 text-slate-300 border-slate-700" },
    review: { text: "Outline ready: review it", tone: "bg-amber-950 text-amber-300 border-amber-800" },
    writing: { text: "Writing", tone: "bg-slate-800 text-slate-300 border-slate-700" },
    done: { text: "Finished", tone: "bg-emerald-950 text-emerald-300 border-emerald-800" },
  }[b.stage];
}

const unitOf = (k: Kind) => (k === "picture" ? "page" : k === "puzzle" ? "puzzle" : k === "play" ? "scene" : "chapter");

function Progress({ value, max }: { value: number; max: number }) {
  const pct = max ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return (
    <div className="h-1.5 rounded bg-slate-800 overflow-hidden" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className="h-full bg-cyan-500" style={{ width: `${pct}%` }} />
    </div>
  );
}

// --- The Kindle / ebook cover (1600 x 2560) ------------------------------------------------

function EbookCover({ book }: { book: Book }) {
  const [st, setSt] = useState<{ busy: boolean; url?: string; notes?: string[]; error?: string }>({ busy: false });
  const make = async () => {
    setSt({ busy: true });
    try {
      const out = await send<{ name: string; notes: string[] }>("POST", `/api/books/${book.id}/ebook-cover`);
      setSt({ busy: false, url: fileUrl(out.name, true), notes: out.notes });
    } catch (e) {
      setSt({ busy: false, error: errText(e) });
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      <button disabled={st.busy} onClick={() => void make()} className={quiet} title="1600×2560 JPEG for Kindle and other ebook stores, in the cover colours">
        {st.busy ? "Making the ebook cover…" : "Ebook cover (1600×2560)"}
      </button>
      {st.url && (
        <>
          <img src={st.url.replace("?download=1", "")} alt="Ebook cover" className="h-24 rounded border border-slate-700" />
          <a href={st.url} className="text-xs text-cyan-400 hover:text-cyan-300">
            Download JPEG
          </a>
        </>
      )}
      {st.notes?.map((n) => (
        <p key={n} className="w-full text-[11px] text-amber-300">
          {n}
        </p>
      ))}
      {st.error && <p className="w-full text-xs text-rose-300">{st.error}</p>}
    </div>
  );
}

// --- Cover colours, a finished cover, upscaling -------------------------------------------

/** The three most common colours of the cover picture (dark first), from the browser's canvas. */
async function coverPalette(src: string): Promise<[string, string, string] | null> {
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = src;
  try {
    await img.decode();
  } catch {
    return null;
  }
  const c = document.createElement("canvas");
  c.width = 48;
  c.height = 72;
  const g = c.getContext("2d");
  if (!g) return null;
  g.drawImage(img, 0, 0, c.width, c.height);
  let px: Uint8ClampedArray;
  try {
    px = g.getImageData(0, 0, c.width, c.height).data;
  } catch {
    return null; // the picture came from another origin without CORS
  }
  const bins = new Map<string, { n: number; r: number; g: number; b: number }>();
  for (let i = 0; i < px.length; i += 4) {
    const k = `${px[i] >> 5},${px[i + 1] >> 5},${px[i + 2] >> 5}`;
    const e = bins.get(k) ?? { n: 0, r: 0, g: 0, b: 0 };
    bins.set(k, { n: e.n + 1, r: e.r + px[i], g: e.g + px[i + 1], b: e.b + px[i + 2] });
  }
  const top = [...bins.values()].sort((a, b) => b.n - a.n).map((e) => [e.r / e.n, e.g / e.n, e.b / e.n]);
  if (!top.length) return null;
  const hex = (v: number[]) => `#${v.map((x) => Math.round(x).toString(16).padStart(2, "0")).join("")}`;
  const light = (v: number[]) => 0.299 * v[0] + 0.587 * v[1] + 0.114 * v[2];
  const bg = top[0];
  // The accent: the most common colour clearly different from the background
  const accent = top.find((v) => Math.abs(light(v) - light(bg)) > 60 || Math.hypot(v[0] - bg[0], v[1] - bg[1], v[2] - bg[2]) > 120) ?? (light(bg) > 128 ? [40, 40, 40] : [230, 200, 120]);
  return [hex(bg), hex(accent), light(bg) > 140 ? "#1a1a1a" : "#ffffff"];
}

function CoverOptions({ book, act }: { book: Book; act: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const colors = book.coverColors;
  const patch = (body: Record<string, unknown>) => act(() => send<Book>("PATCH", `/api/books/${book.id}`, body));
  const setColor = (k: "bg" | "accent" | "fg", v: string) => {
    const c = { bg: colors?.bg ?? "#1f2a44", accent: colors?.accent ?? "#d9a441", fg: colors?.fg ?? "#f5efe0", [k]: v };
    void patch({ coverColors: [c.bg, c.accent, c.fg] });
  };
  return (
    <div className="pt-2 space-y-1.5">
      {book.cover && (
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1.5 text-[11px] text-slate-400">
            <input type="checkbox" checked={Boolean(book.coverHasText)} onChange={(e) => void patch({ coverHasText: e.target.checked })} />
            The cover already has its title (print it as it is)
          </label>
          <button
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void act(() => send<Book>("POST", `/api/books/${book.id}/cover/upscale`)).finally(() => setBusy(false));
            }}
            className="text-[11px] text-cyan-400 hover:text-cyan-300 disabled:opacity-50"
            title="4x larger and sharper on the graphics card, for 300 dpi print"
          >
            {busy ? "Upscaling on the graphics card…" : "Upscale cover 4×"}
          </button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
        <span>Cover colours:</span>
        {(
          [
            ["bg", "Background", colors?.bg ?? "#1f2a44"],
            ["accent", "Accent", colors?.accent ?? "#d9a441"],
            ["fg", "Text", colors?.fg ?? "#f5efe0"],
          ] as const
        ).map(([k, label, v]) => (
          <label key={k} className="flex items-center gap-1" title={label}>
            <input type="color" value={v} onChange={(e) => setColor(k, e.target.value)} className="h-5 w-6 bg-transparent border-0 p-0 cursor-pointer" aria-label={`Cover ${label.toLowerCase()} colour`} />
            {label}
          </label>
        ))}
        {book.cover && (
          <button
            onClick={async () => {
              const p = await coverPalette(imageUrl(book.cover!));
              if (p) void patch({ coverColors: p });
            }}
            className="text-cyan-400 hover:text-cyan-300"
          >
            Match the cover picture
          </button>
        )}
        {colors && (
          <button onClick={() => void patch({ coverColors: [] })} className="text-slate-500 hover:text-slate-300">
            Reset
          </button>
        )}
        {!colors && <span className="text-slate-600">(picked from the title)</span>}
      </div>
    </div>
  );
}

// --- New book ------------------------------------------------------------------

const KIND_DEFAULTS: Record<Kind, { count: number; words: number }> = {
  novel: { count: 20, words: 2500 },
  ebook: { count: 10, words: 1500 },
  picture: { count: 14, words: 40 },
  puzzle: { count: 20, words: 250 },
  play: { count: 12, words: 1500 },
};

const PLACEHOLDER: Record<Kind, string> = {
  novel: "A lighthouse keeper on a remote Scottish island finds a message in a bottle written by her future self, warning her about the night of the great storm…",
  ebook: "A practical guide for complete beginners to bake their first sourdough loaf at home, from starter to slicing, with a weekly schedule…",
  picture: "A shy hedgehog called Pip is scared of the dark, until the fireflies in the garden show him the night is full of friends. For ages 3–6, about bravery.",
  puzzle: "Cosy murder mysteries in a 1920s seaside hotel, solved by a retired cook with a sharp eye for detail.",
  play: "Two estranged sisters spend one night clearing out their late father's barbershop and find the letters he never sent. A one-set drama with humour.",
};

function NewBook({ onMade, onCancel, pictures, initial }: { onMade: (id: string) => void; onCancel: () => void; pictures: boolean; initial?: Concept | null }) {
  const proj = useProjects();
  // From niche research: the idea's kind, title, audience and brief
  const [kind, setKind] = useState<Kind>(initial?.kind ?? "novel");
  const [f, setF] = useState({
    brief: initial ? `${initial.brief}${initial.angle ? `\n\nAngle: ${initial.angle}` : ""}` : "",
    title: initial?.title ?? "",
    author: "",
    genre: initial?.keyword ?? "",
    audience: initial?.audience ?? "",
    style: "",
    chapterCount: KIND_DEFAULTS[initial?.kind ?? "novel"].count,
    chapterWords: KIND_DEFAULTS[initial?.kind ?? "novel"].words,
    artStyle: "",
    puzzleType: "mystery",
    difficulty: "medium",
    playFormat: "stage",
  });
  const [pending, setPending] = useState<PendingSource[]>([]);
  const [faithful, setFaithful] = useState(true);
  const [usePictures, setUsePictures] = useState(true);
  const [autopilot, setAutopilot] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const pick = (k: Kind) => {
    setKind(k);
    setF((x) => ({ ...x, chapterCount: KIND_DEFAULTS[k].count, chapterWords: KIND_DEFAULTS[k].words }));
  };
  const create = async () => {
    setBusy("Creating…");
    setError(null);
    try {
      // With sources, the book waits (paused) until they're all in
      const b = await send<Book>("POST", "/api/books", { ...f, kind, project: proj.target, start: pending.length === 0, faithful, pictures: usePictures, autopilot });
      const failed: string[] = [];
      for (const s of pending) {
        setBusy(`Adding ${pendingName(s)}…`);
        try {
          await addSource(b.id, s);
        } catch (e) {
          failed.push(`${pendingName(s)}: ${errText(e)}`);
        }
      }
      if (pending.length && !failed.length) await send("PATCH", `/api/books/${b.id}`, { paused: false });
      if (failed.length) alert(`Some sources couldn't be added, so the book is paused. Fix them on its page, then press Resume.\n\n${failed.join("\n")}`);
      onMade(b.id);
    } catch (e) {
      setError(errText(e));
      setBusy(null);
    }
  };
  const fiction = kind === "novel" || kind === "picture" || kind === "play";
  const unit = unitOf(kind);
  return (
    <div className="max-w-2xl space-y-3">
      <h2 className="text-lg font-semibold text-slate-100">New book</h2>
      {initial && <p className="text-xs text-cyan-300">From your niche research: “{initial.title}”. Adjust anything, then start planning.</p>}
      <div className="flex flex-wrap gap-2">
        {(["novel", "ebook", "picture", "puzzle", "play"] as const).map((k) => (
          <button key={k} onClick={() => pick(k)} className={`${btn} border ${kind === k ? "border-cyan-600 bg-cyan-950 text-cyan-300" : "border-slate-700 text-slate-400 hover:bg-slate-800"}`}>
            {{ novel: "Novel / fiction", ebook: "Ebook / nonfiction", picture: "Children's picture book", puzzle: "Puzzle / mystery book", play: "Play / screenplay" }[k]}
          </button>
        ))}
      </div>
      <label className="block text-xs text-slate-400">
        {kind === "ebook" ? "What it teaches (or what to make from your content)" : kind === "puzzle" ? "The theme" : "The story"}
        <textarea value={f.brief} onChange={(e) => set("brief", e.target.value)} rows={4} maxLength={6000} className={`${input} mt-1`} placeholder={PLACEHOLDER[kind]} />
      </label>

      {kind === "play" && (
        <label className="block text-xs text-slate-400">
          Kind of script
          <select
            value={f.playFormat}
            onChange={(e) => {
              const screen = e.target.value === "screen";
              setF((x) => ({ ...x, playFormat: e.target.value, chapterCount: screen ? 30 : 12, chapterWords: screen ? 700 : 1500 }));
            }}
            className={`${input} mt-1`}
          >
            <option value="stage">Stage play (dialogue and stage directions, scene by scene)</option>
            <option value="screen">Screenplay (INT./EXT. scene headings, action and dialogue)</option>
          </select>
        </label>
      )}
      {kind === "puzzle" && (
        <div className="flex flex-wrap gap-3">
          <label className="text-xs text-slate-400">
            Puzzles
            <select value={f.puzzleType} onChange={(e) => set("puzzleType", e.target.value)} className={`${input} mt-1`}>
              <option value="mystery">Whodunit cases (suspect, place, weapon)</option>
              <option value="logic">Logic grid puzzles</option>
              <option value="wordsearch">Word searches (themed word lists)</option>
              <option value="sudoku">Sudoku</option>
            </select>
          </label>
          <label className="text-xs text-slate-400">
            Difficulty
            <select value={f.difficulty} onChange={(e) => set("difficulty", e.target.value)} className={`${input} mt-1`}>
              {f.puzzleType === "wordsearch" ? (
                <>
                  <option value="easy">Easy (12×12, 10 words, across and down)</option>
                  <option value="medium">Medium (15×15, 15 words, diagonals)</option>
                  <option value="hard">Hard (17×17, 20 words, any direction)</option>
                </>
              ) : f.puzzleType === "sudoku" ? (
                <>
                  <option value="easy">Easy (40 numbers given)</option>
                  <option value="medium">Medium (32 given)</option>
                  <option value="hard">Hard (26 given)</option>
                </>
              ) : (
                <>
                  <option value="easy">Easy (4 people, 3 categories)</option>
                  <option value="medium">Medium (4 people, 4 categories)</option>
                  <option value="hard">Hard (5 people, 4 categories)</option>
                </>
              )}
            </select>
          </label>
        </div>
      )}

      <div className="grid sm:grid-cols-2 gap-3">
        <label className="text-xs text-slate-400">
          Title (optional: the Writer suggests one)
          <input value={f.title} onChange={(e) => set("title", e.target.value)} maxLength={200} className={`${input} mt-1`} />
        </label>
        <label className="text-xs text-slate-400">
          Author name
          <input value={f.author} onChange={(e) => set("author", e.target.value)} maxLength={120} className={`${input} mt-1`} placeholder="Anonymous" />
        </label>
        {kind !== "picture" && kind !== "puzzle" && (
          <label className="text-xs text-slate-400">
            {fiction ? "Genre" : "Topic area"}
            <input value={f.genre} onChange={(e) => set("genre", e.target.value)} maxLength={120} className={`${input} mt-1`} placeholder={fiction ? "Cozy mystery, literary thriller…" : "Baking, personal finance…"} />
          </label>
        )}
        <label className="text-xs text-slate-400">
          Audience
          <input
            value={f.audience}
            onChange={(e) => set("audience", e.target.value)}
            maxLength={300}
            className={`${input} mt-1`}
            placeholder={kind === "picture" ? "Ages 3–6, read aloud at bedtime" : kind === "puzzle" ? "Adults who like cosy mysteries" : fiction ? "Adult readers, young adult…" : "Complete beginners, busy parents…"}
          />
        </label>
      </div>
      {kind === "picture" ? (
        <label className="block text-xs text-slate-400">
          Art style (optional)
          <input value={f.artStyle} onChange={(e) => set("artStyle", e.target.value)} maxLength={300} className={`${input} mt-1`} placeholder="Soft watercolour, warm pastel colours, gentle rounded shapes" />
        </label>
      ) : (
        <label className="block text-xs text-slate-400">
          Style and voice
          <input
            value={f.style}
            onChange={(e) => set("style", e.target.value)}
            maxLength={1000}
            className={`${input} mt-1`}
            placeholder={kind === "play" ? "Sharp, funny dialogue that turns serious; few stage directions; one set" : kind === "novel" ? "First person, present tense, wry and atmospheric, short chapters that end on hooks" : kind === "puzzle" ? "Witty, a little gothic, each story about one page" : "Friendly and encouraging, plain English, a checklist at the end of each chapter"}
          />
        </label>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs text-slate-400">
          {unit === "page" ? "Pages" : unit === "puzzle" ? "Puzzles" : unit === "scene" ? "Scenes" : "Chapters"}
          <input type="number" min={1} max={60} value={f.chapterCount} onChange={(e) => set("chapterCount", Number(e.target.value))} className={`${input} mt-1 w-24`} />
        </label>
        <label className="text-xs text-slate-400">
          Words per {unit === "puzzle" ? "story" : unit}
          <input type="number" min={5} max={8000} step={kind === "picture" ? 5 : 50} value={f.chapterWords} onChange={(e) => set("chapterWords", Number(e.target.value))} className={`${input} mt-1 w-32`} />
        </label>
        <p className="text-xs text-slate-500 pb-2">≈ {num(f.chapterCount * f.chapterWords)} words</p>
      </div>
      {kind === "picture" && (
        <label className="flex items-center gap-2 text-xs text-slate-300">
          <input type="checkbox" checked={usePictures} onChange={(e) => setUsePictures(e.target.checked)} />
          Illustrate every page with the picture tool (ComfyUI on this PC){!pictures && <span className="text-amber-300"> — the tools service isn't set up, so turn this off or set TOOLS_URL</span>}
        </label>
      )}

      {kind !== "puzzle" && (
        <details className="rounded border border-slate-800 p-3" open={pending.length > 0}>
          <summary className="text-sm text-slate-200 cursor-pointer">Start from my own content (optional)</summary>
          <p className="text-[11px] text-slate-500 mt-1 mb-2">Blog posts, a Google Doc, YouTube videos, PDFs, Word files, recordings or notes. The Writer plans the book around them and writes each chapter from the matching passages.</p>
          <SourcePicker onAdd={(l) => setPending((p) => [...p, ...l])} />
          {pending.length > 0 && (
            <>
              <ul className="mt-2 space-y-1 text-xs">
                {pending.map((s, i) => (
                  <li key={i} className="flex items-center gap-2">
                    <span className="text-[10px] uppercase text-slate-500 w-10">{s.kind}</span>
                    <span className="flex-1 truncate text-slate-300">{pendingName(s)}</span>
                    <button onClick={() => setPending((p) => p.filter((_, j) => j !== i))} className="text-slate-500 hover:text-rose-300" aria-label="Remove">
                      ✕
                    </button>
                  </li>
                ))}
              </ul>
              <label className="flex items-center gap-2 text-xs text-slate-300 mt-2">
                <input type="checkbox" checked={faithful} onChange={(e) => setFaithful(e.target.checked)} />
                Stay true to my content (repurpose it; don't add facts that aren't in it)
              </label>
            </>
          )}
        </details>
      )}

      <p className="text-xs text-slate-500">
        {kind === "puzzle"
          ? "Puzzles are built and checked in code, so each has exactly one answer. The Writer writes the stories and never sees the answers."
          : autopilot
            ? "Autopilot: the Writer plans, approves its own outline, writes the whole book, then makes the listing kit and the ebook cover. You're told when it's ready for KDP."
            : "The Writer plans first and nothing is written until you've checked and approved the outline."}
      </p>
      <label className="flex items-start gap-2 text-xs text-slate-400">
        <input type="checkbox" checked={autopilot} onChange={(e) => setAutopilot(e.target.checked)} className="mt-0.5" />
        <span>Autopilot: don't wait for me to approve the outline; finish with the listing kit and ebook cover, ready for KDP.</span>
      </label>
      {error && <p className="text-xs text-rose-300">{error}</p>}
      <div className="flex items-center gap-2">
        <button disabled={Boolean(busy) || f.brief.trim().length < 10} onClick={() => void create()} className={primary}>
          {busy ?? "Start planning"}
        </button>
        <button onClick={onCancel} className={quiet}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// --- Outline editor (review stage) -----------------------------------------------

interface Draft {
  from?: number;
  title: string;
  beats: string;
  text?: string;
}

function OutlineEditor({ book, onSaved }: { book: Book; onSaved: (b: Book) => void }) {
  const picture = book.kind === "picture";
  const [rows, setRows] = useState<Draft[]>(() => book.chapters.map((c, i) => ({ from: i, title: c.title, beats: c.beats, ...(picture ? { text: c.text ?? "" } : {}) })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const edit = (i: number, k: "title" | "beats" | "text", v: string) => setRows((r) => r.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
  const move = (i: number, d: -1 | 1) =>
    setRows((r) => {
      const n = [...r];
      const j = i + d;
      if (j < 0 || j >= n.length) return r;
      [n[i], n[j]] = [n[j], n[i]];
      return n;
    });
  const save = async (approve: boolean) => {
    setBusy(true);
    setError(null);
    try {
      let b = await send<Book>("PATCH", `/api/books/${book.id}`, { chapters: rows });
      if (approve) b = await send<Book>("POST", `/api/books/${book.id}/approve`);
      onSaved(b);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const unit = unitOf(book.kind);
  return (
    <div className="space-y-2">
      {rows.map((r, i) => {
        const pv = r.from !== undefined ? book.chapters[r.from]?.puzzleView : undefined;
        return (
          <div key={i} className="rounded border border-slate-800 bg-slate-900/50 p-2 space-y-1.5">
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500 w-6 text-right">{i + 1}</span>
              <input value={r.title} onChange={(e) => edit(i, "title", e.target.value)} maxLength={200} className={`${input} flex-1`} aria-label={`${unit} ${i + 1} title`} />
              <button onClick={() => move(i, -1)} disabled={i === 0} className="text-slate-500 hover:text-slate-200 disabled:opacity-30 px-1" aria-label="Move up">
                ↑
              </button>
              <button onClick={() => move(i, 1)} disabled={i === rows.length - 1} className="text-slate-500 hover:text-slate-200 disabled:opacity-30 px-1" aria-label="Move down">
                ↓
              </button>
              <button onClick={() => setRows((x) => x.filter((_, j) => j !== i))} disabled={rows.length === 1} className="text-slate-500 hover:text-rose-300 disabled:opacity-30 px-1" aria-label={`Remove ${unit}`}>
                ✕
              </button>
            </div>
            {picture && (
              <textarea value={r.text ?? ""} onChange={(e) => edit(i, "text", e.target.value)} rows={2} maxLength={1500} className={`${input} text-sm font-serif`} aria-label={`Page ${i + 1} text`} placeholder="The words on the page" />
            )}
            <textarea
              value={r.beats}
              onChange={(e) => edit(i, "beats", e.target.value)}
              rows={2}
              maxLength={3000}
              className={`${input} text-xs`}
              aria-label={picture ? `Page ${i + 1} picture` : `Chapter ${i + 1} beats`}
              placeholder={picture ? "What the picture shows" : book.kind === "puzzle" ? "The scene" : "What happens"}
            />
            {pv && (
              <p className="text-[11px] text-slate-500">
                {pv.categories.join(" · ")} · {pv.clues.length} clues, one answer
              </p>
            )}
          </div>
        );
      })}
      <button onClick={() => setRows((x) => [...x, { title: picture ? `Page ${x.length + 1}` : `${unit[0].toUpperCase()}${unit.slice(1)} ${x.length + 1}`, beats: "", ...(picture ? { text: "" } : {}) }])} disabled={rows.length >= 60} className={quiet}>
        + Add {unit}
      </button>
      {error && <p className="text-xs text-rose-300">{error}</p>}
      <div className="flex flex-wrap gap-2 pt-1">
        <button disabled={busy} onClick={() => void save(true)} className={primary}>
          Approve and start {book.kind === "picture" ? (book.art?.off ? "finishing" : "illustrating") : "writing"}
        </button>
        <button disabled={busy} onClick={() => void save(false)} className={quiet}>
          Save changes
        </button>
      </div>
    </div>
  );
}

// --- One chapter, page or puzzle (writing and done) --------------------------------

// Whether OpenNotebookLM is connected (asked once per page load)
let notebookStatus: Promise<{ configured: boolean }> | null = null;
function useNotebook(): boolean {
  const [ok, setOk] = useState(false);
  useEffect(() => {
    notebookStatus ??= getJson<{ configured: boolean }>("/api/notebook/status").catch(() => ({ configured: false }));
    void notebookStatus.then((s) => setOk(Boolean(s.configured)));
  }, []);
  return ok;
}

const ROLE_LABEL = { source: "Source", scripture: "Scripture", commentary: "Commentary", application: "Your application" } as const;
const ROLE_TONE = { source: "text-cyan-300", scripture: "text-amber-300", commentary: "text-violet-300", application: "text-emerald-300" } as const;
const clockOf = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** A chapter's research pack: each claim with the passage that supports it, and your review. */
function ResearchPackPanel({ book, ch, i, busy, onChange }: { book: Book; ch: Chapter; i: number; busy: boolean; onChange: (b: Book) => void }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pack = ch.pack;
  const make = async () => {
    setWorking(true);
    setError(null);
    try {
      onChange(await send<Book>("POST", `/api/books/${book.id}/chapters/${i}/pack`));
    } catch (e) {
      setError(errText(e));
    } finally {
      setWorking(false);
    }
  };
  const review = async (n: number, change: { status?: string; role?: string }) => {
    try {
      onChange(await send<Book>("PATCH", `/api/books/${book.id}/chapters/${i}/pack/claims/${n}`, change));
    } catch (e) {
      setError(errText(e));
    }
  };
  const usedOlder = ch.writtenWith && pack && ch.writtenWith !== pack.id ? ch.packs?.find((p) => p.id === ch.writtenWith) : undefined;
  return (
    <div className="rounded border border-slate-800 p-2 space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-slate-300 font-medium">🔎 Research pack</span>
        {pack && <span className="text-slate-500">{new Date(pack.at).toLocaleString()} · {pack.claims.length} claims{pack.modelUsed && !pack.fallback ? ` · ${pack.modelUsed}` : ""}</span>}
        {ch.writtenWith && pack && ch.writtenWith === pack.id && <span className="text-emerald-400">this draft was written from it</span>}
        {usedOlder && <span className="text-amber-300">this draft used an earlier pack ({new Date(usedOlder.at).toLocaleDateString()})</span>}
        <button disabled={busy || working} onClick={() => void make()} className="ml-auto text-cyan-400 hover:text-cyan-300 disabled:opacity-50">
          {working ? "Researching… (a minute or two)" : pack ? "Make a new pack" : "Make the research pack"}
        </button>
      </div>
      {error && <p className="text-[11px] text-rose-300">{error}</p>}
      {pack?.fallback && <p className="text-[11px] text-amber-300">⚠️ The notebook's model didn't answer, so these are source excerpts only (model_used: fallback). Check Ollama for OpenNotebookLM, then make a new pack.</p>}
      {pack && (
        <div className="overflow-x-auto">
          <table className="w-full text-[11px] border-collapse">
            <thead>
              <tr className="text-slate-500 text-left">
                <th className="py-1 pr-2 font-normal">Claim</th>
                <th className="py-1 pr-2 font-normal">Supporting passage</th>
                <th className="py-1 pr-2 font-normal">Kind</th>
                <th className="py-1 font-normal">Your review</th>
              </tr>
            </thead>
            <tbody>
              {pack.claims.map((c, n) => (
                <tr key={n} className={`border-t border-slate-800 align-top ${c.status === "rejected" ? "opacity-50" : ""}`}>
                  <td className="py-1.5 pr-2 text-slate-200 min-w-[12rem]">
                    {c.text}
                    {c.supported === false && <span className="block text-rose-300">not supported by its cited passage</span>}
                  </td>
                  <td className="py-1.5 pr-2 text-slate-400 min-w-[14rem]">
                    {c.evidence.length === 0 && <span className="text-slate-600">— no source: the author's own</span>}
                    {c.evidence.map((e) => (
                      <a key={e.label} href={e.link} target="_blank" rel="noopener" className="block hover:text-cyan-300" title="Open the passage">
                        “{e.excerpt.slice(0, 160)}
                        {e.excerpt.length > 160 ? "…" : ""}”
                        <span className="block text-cyan-400">
                          {e.title}
                          {e.page !== undefined ? `, p. ${e.page}` : ""}
                          {e.timestamp !== undefined ? ` at ${clockOf(e.timestamp)}` : ""}
                          {e.section ? `, § ${e.section}` : ""} ↗
                        </span>
                      </a>
                    ))}
                  </td>
                  <td className="py-1.5 pr-2">
                    <select value={c.role} onChange={(ev) => void review(n, { role: ev.target.value })} className={`bg-slate-950 border border-slate-700 rounded px-1 py-0.5 ${ROLE_TONE[c.role]}`}>
                      {(["source", "scripture", "commentary", "application"] as const).map((r) => (
                        <option key={r} value={r}>
                          {ROLE_LABEL[r]}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="py-1.5">
                    <select value={c.status} onChange={(ev) => void review(n, { status: ev.target.value })} className="bg-slate-950 border border-slate-700 rounded px-1 py-0.5 text-slate-300">
                      <option value="unreviewed">Not reviewed</option>
                      <option value="approved">Approved</option>
                      <option value="needs-work">Needs work</option>
                      <option value="rejected">Leave out</option>
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-[11px] text-slate-500 pt-1">The next draft of this chapter is written from this pack (claims you leave out aren't used), keeping sources and your own application apart. Each draft keeps the pack it used.</p>
        </div>
      )}
    </div>
  );
}

function ChapterRow({ book, ch, i, busy, onChange }: { book: Book; ch: Chapter; i: number; busy: boolean; onChange: (b: Book) => void }) {
  const [open, setOpen] = useState(false);
  const notebook = useNotebook();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(ch.text ?? "");
  const [note, setNote] = useState("");
  const [showAnswer, setShowAnswer] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picture = book.kind === "picture";
  const pv = ch.puzzleView;
  const done = picture ? Boolean(ch.text && (ch.image || book.art?.off)) : book.kind === "puzzle" ? Boolean((ch.text || book.puzzle?.type === "sudoku") && pv) : Boolean(ch.text && ch.summary);
  const status = done ? "done" : ch.text ? "drafting" : "planned";
  const act = async (fn: () => Promise<Book>) => {
    setError(null);
    try {
      onChange(await fn());
      setEditing(false);
      setNote("");
    } catch (e) {
      setError(errText(e));
    }
  };
  const rewrite = (part: "text" | "picture" | "puzzle") => act(() => send<Book>("POST", `/api/books/${book.id}/chapters/${i}/rewrite`, { note, part }));
  return (
    <div className="border-b border-slate-800 last:border-0">
      <button onClick={() => setOpen((o) => !o)} className="w-full flex items-center gap-3 py-2 text-left hover:bg-slate-900/60 px-1" aria-expanded={open}>
        <span className="text-xs text-slate-500 w-6 text-right">{i + 1}</span>
        {picture && ch.image && <img src={fileUrl(ch.image)} alt="" className="h-8 w-8 rounded object-cover" />}
        <span className="flex-1 text-sm text-slate-200 truncate">{picture ? ch.text || ch.title : ch.title}</span>
        <span className={`text-[11px] ${status === "done" ? "text-emerald-400" : status === "drafting" ? "text-cyan-400" : "text-slate-500"}`}>
          {picture
            ? ch.image ? "illustrated" : ch.text ? (book.art?.off ? "text" : "needs picture") : "planned"
            : book.puzzle?.type === "sudoku"
              ? pv ? "made" : "planned"
              : status === "planned" ? "planned" : `${num(ch.words ?? 0)} words`}
        </span>
      </button>
      {open && (
        <div className="pl-9 pr-1 pb-3 space-y-2">
          {picture && ch.image && <img src={fileUrl(ch.image)} alt={ch.beats} className="max-h-80 rounded border border-slate-800" />}
          <p className="text-xs text-slate-400">
            <span className="text-slate-500">{picture ? "Picture" : book.kind === "novel" || book.kind === "play" ? "Beats" : book.kind === "puzzle" ? "Scene" : "Covers"}:</span> {ch.beats || "—"}
          </p>
          {ch.note && <p className="text-xs text-amber-300">Your note: {ch.note}</p>}
          {notebook && (book.kind === "novel" || book.kind === "ebook" || book.kind === "play") && <ResearchPackPanel book={book} ch={ch} i={i} busy={busy} onChange={onChange} />}
          {editing ? (
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={picture ? 3 : 18} className={`${input} font-serif leading-relaxed`} />
          ) : ch.text ? (
            <div className={`rounded bg-slate-950 border border-slate-800 p-3 text-slate-300 font-serif leading-relaxed whitespace-pre-wrap ${picture ? "text-base" : "text-sm max-h-96 overflow-y-auto"}`}>{ch.text}</div>
          ) : null}
          {pv?.grid && (
            <div className="rounded border border-slate-800 p-3 text-xs space-y-2">
              <pre className="font-mono text-slate-300 leading-tight tracking-[0.35em]">{pv.grid.join("\n")}</pre>
              <p className="text-slate-400">Find: {pv.words?.join(", ")}</p>
            </div>
          )}
          {pv?.givens && (
            <div className="rounded border border-slate-800 p-3 text-xs">
              <table className="border-collapse border-2 border-slate-400 font-mono text-slate-200">
                <tbody>
                  {Array.from({ length: 9 }, (_, r) => (
                    <tr key={r}>
                      {Array.from({ length: 9 }, (_, c) => (
                        <td key={c} className={`w-6 h-6 text-center border border-slate-700 ${c % 3 === 2 && c < 8 ? "border-r-2 border-r-slate-400" : ""} ${r % 3 === 2 && r < 8 ? "border-b-2 border-b-slate-400" : ""}`}>
                          {pv.givens![r * 9 + c] || ""}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {pv && !pv.grid && !pv.givens && (
            <div className="rounded border border-slate-800 p-3 text-xs space-y-2">
              {pv.crime && <p className="text-slate-300">{pv.crime}</p>}
              <p className="text-slate-500">{pv.categories.join(" · ")}</p>
              <ol className="list-decimal pl-5 space-y-0.5 text-slate-300">
                {pv.clues.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ol>
              <button onClick={() => setShowAnswer((s) => !s)} className="text-cyan-400 hover:text-cyan-300">
                {showAnswer ? "Hide the answer" : "Show the answer"}
              </button>
              {showAnswer && (
                <div className="text-slate-300">
                  {pv.answer && <p className="font-medium">{pv.answer}</p>}
                  <table className="mt-1 border-collapse">
                    <tbody>
                      {pv.rows.map((r) => (
                        <tr key={r[0]}>
                          {r.map((x, j) => (
                            <td key={j} className="border border-slate-700 px-2 py-0.5">
                              {x}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
          {ch.summary && !editing && (
            <p className="text-[11px] text-slate-500">
              <span className="text-slate-400">Continuity note:</span> {ch.summary}
            </p>
          )}
          {ch.model && <p className="text-[11px] text-slate-600">Written by {ch.model}</p>}
          {error && <p className="text-xs text-rose-300">{error}</p>}
          {book.puzzle?.type === "sudoku" && pv && (
            <div className="flex flex-wrap items-center gap-2">
              <button disabled={busy} onClick={() => void rewrite("puzzle")} className={quiet} title="A different grid at the same difficulty">
                New puzzle
              </button>
            </div>
          )}
          {(ch.text || ch.image) && book.puzzle?.type !== "sudoku" && (
            <div className="flex flex-wrap items-center gap-2">
              {editing ? (
                <>
                  <button disabled={busy} onClick={() => void act(() => send<Book>("PATCH", `/api/books/${book.id}`, { chapters: book.chapters.map((_, j) => (j === i ? { from: j, text } : { from: j })) }))} className={primary}>
                    Save text
                  </button>
                  <button onClick={() => setEditing(false)} className={quiet}>
                    Cancel
                  </button>
                </>
              ) : (
                <>
                  <button
                    disabled={busy}
                    onClick={() => {
                      setText(ch.text ?? "");
                      setEditing(true);
                    }}
                    className={quiet}
                  >
                    Edit text
                  </button>
                  {picture && !book.art?.off && (
                    <button disabled={busy} onClick={() => void rewrite("picture")} className={quiet}>
                      Draw again
                    </button>
                  )}
                  {book.kind === "puzzle" && (
                    <button disabled={busy} onClick={() => void rewrite("puzzle")} className={quiet} title={book.puzzle?.type === "wordsearch" ? "Same words, a new grid" : "Same people and places, new clues and answer"}>
                      New puzzle
                    </button>
                  )}
                  <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} placeholder="Note for a rewrite (optional): more dialogue, slower pace…" className={`${input} text-xs flex-1 min-w-48`} />
                  <button disabled={busy} onClick={() => void rewrite("text")} className={quiet}>
                    Rewrite {picture ? "text" : book.kind === "puzzle" ? "story" : ""}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// --- Picture book art settings -------------------------------------------------------

function ArtPanel({ book, onChange, busy }: { book: Book; onChange: (b: Book) => void; busy: boolean }) {
  const [style, setStyle] = useState(book.art?.style ?? "");
  const [characters, setCharacters] = useState(book.art?.characters ?? "");
  const [error, setError] = useState<string | null>(null);
  const save = async (patch: Record<string, unknown>) => {
    setError(null);
    try {
      onChange(await send<Book>("PATCH", `/api/books/${book.id}`, { art: patch }));
    } catch (e) {
      setError(errText(e));
    }
  };
  if (!book.art) return null;
  return (
    <section className="rounded border border-slate-800 p-3 space-y-2">
      <h3 className="text-sm font-medium text-slate-200">Pictures</h3>
      <p className="text-[11px] text-slate-500">Every picture uses this style and these character descriptions word for word, with the same seed ({book.art.seed}), so the characters stay recognisable from page to page.</p>
      <label className="block text-xs text-slate-400">
        Art style
        <input value={style} onChange={(e) => setStyle(e.target.value)} maxLength={300} className={`${input} mt-1 text-xs`} />
      </label>
      <label className="block text-xs text-slate-400">
        Characters
        <textarea value={characters} onChange={(e) => setCharacters(e.target.value)} rows={3} maxLength={2000} className={`${input} mt-1 text-xs`} />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button disabled={busy} onClick={() => void save({ style, characters })} className={quiet}>
          Save
        </button>
        <label className="flex items-center gap-2 text-xs text-slate-300">
          <input type="checkbox" checked={!book.art.off} disabled={busy} onChange={(e) => void save({ off: !e.target.checked })} />
          Make pictures with the picture tool
        </label>
      </div>
      <p className="text-[11px] text-slate-500">Changing the style or characters affects pictures made from now on; use “Draw again” on a page to redo one.</p>
      {error && <p className="text-xs text-rose-300">{error}</p>}
    </section>
  );
}

// --- Audiobook panel --------------------------------------------------------------

const VOICES: Record<string, string> = {
  af_heart: "Heart (US, female)",
  af_bella: "Bella (US, female)",
  af_nicole: "Nicole (US, female, soft)",
  af_sarah: "Sarah (US, female)",
  af_sky: "Sky (US, female)",
  am_adam: "Adam (US, male)",
  am_michael: "Michael (US, male)",
  am_fenrir: "Fenrir (US, male)",
  am_puck: "Puck (US, male)",
  bf_emma: "Emma (UK, female)",
  bf_isabella: "Isabella (UK, female)",
  bm_george: "George (UK, male)",
  bm_lewis: "Lewis (UK, male)",
};

function AudiobookPanel({ book, available, onRefresh }: { book: Book; available: boolean; onRefresh: () => void }) {
  const [voice, setVoice] = useState("bm_george");
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stopRef = useRef(false);

  const speakChapter = async (n: number): Promise<boolean> => {
    setBusy(n);
    setError(null);
    try {
      await send("POST", `/api/books/${book.id}/chapters/${n}/speak`, { voice });
      onRefresh();
      return true;
    } catch (e) {
      setError(`Chapter ${n + 1}: ${errText(e)}`);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const generateAll = async () => {
    stopRef.current = false;
    setError(null);
    for (let n = 0; n < book.chapters.length; n++) {
      if (stopRef.current) break;
      if (!book.chapters[n].text?.trim()) continue;
      const ok = await speakChapter(n);
      if (!ok) break;
    }
  };

  const removeAudio = async (n: number) => {
    try {
      await send("DELETE", `/api/books/${book.id}/chapters/${n}/speak`);
      onRefresh();
    } catch (e) {
      setError(errText(e));
    }
  };

  const textChapters = book.chapters.filter((c) => c.text?.trim());
  const doneCount = book.chapters.filter((c) => c.audio).length;

  if (!available) {
    return (
      <section className="rounded border border-slate-800 p-3 space-y-1">
        <h3 className="text-sm font-medium text-slate-200">Audiobook</h3>
        <p className="text-[11px] text-slate-500">Set VOICE_URL in .env to narrate this book (Kokoro voice service).</p>
      </section>
    );
  }

  return (
    <section className="rounded border border-slate-800 p-3 space-y-3">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-medium text-slate-200 flex-1">Audiobook</h3>
        {doneCount > 0 && (
          <span className="text-[11px] text-emerald-400">
            {doneCount} of {textChapters.length} narrated
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-xs text-slate-400">
          Voice
          <select value={voice} onChange={(e) => setVoice(e.target.value)} className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200">
            {Object.entries(VOICES).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {busy === null ? (
          <button disabled={!textChapters.length} onClick={() => void generateAll()} className={quiet}>
            Narrate all
          </button>
        ) : (
          <button
            onClick={() => {
              stopRef.current = true;
            }}
            className={`${btn} border border-rose-800 text-rose-300 hover:bg-rose-950`}
          >
            Stop after this chapter
          </button>
        )}
      </div>
      {error && <p className="text-xs text-rose-300">{error}</p>}
      <div className="space-y-1">
        {book.chapters.map((ch, n) => {
          if (!ch.text?.trim()) return null;
          const isGenerating = busy === n;
          return (
            <div key={n} className={`flex items-center gap-2 rounded px-2 py-1.5 ${isGenerating ? "bg-cyan-950/30 border border-cyan-900" : "border border-slate-800/50"}`}>
              <span className="text-[11px] text-slate-500 w-5 text-right shrink-0">{n + 1}</span>
              <span className="flex-1 text-xs text-slate-300 truncate">{ch.title}</span>
              {isGenerating ? (
                <span className="text-[11px] text-cyan-300 shrink-0">Narrating…</span>
              ) : ch.audio ? (
                <>
                  <audio src={fileUrl(ch.audio)} controls preload="none" className="h-6 w-36 shrink-0" />
                  <a href={fileUrl(ch.audio, true)} className="text-[11px] text-cyan-400 hover:text-cyan-300 shrink-0" title="Download WAV">
                    ↓
                  </a>
                  <button onClick={() => void removeAudio(n)} className="text-[10px] text-slate-500 hover:text-rose-300 shrink-0" title="Remove audio">
                    ✕
                  </button>
                </>
              ) : (
                <button disabled={busy !== null} onClick={() => void speakChapter(n)} className="text-[11px] text-slate-500 hover:text-cyan-300 disabled:opacity-40 shrink-0">
                  Narrate
                </button>
              )}
            </div>
          );
        })}
      </div>
      {textChapters.length === 0 && <p className="text-xs text-slate-500">Write at least one chapter first.</p>}
    </section>
  );
}

// --- One book --------------------------------------------------------------------

function BookView({ id, meta, onGone, onChanged }: { id: string; meta: ListReply | null; onGone: () => void; onChanged: () => void }) {
  const [book, setBook] = useState<Book | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bibleOpen, setBibleOpen] = useState(false);
  const [bible, setBible] = useState("");
  const [trim, setTrim] = useState("");
  const [pdf, setPdf] = useState<{ busy: boolean; url?: string; error?: string }>({ busy: false });
  const live = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    getJson<Book>(`/api/books/${id}`)
      .then((b) => {
        setBook(b);
        setError(null);
      })
      .catch((e) => setError(errText(e)));
  }, [id]);
  useEffect(() => {
    setBook(null);
    setPdf({ busy: false });
    load();
  }, [load]);
  // Poll while the Writer is working on it, more slowly otherwise
  const active = Boolean(book?.running) || Boolean(book?.wantListing) || ((book?.stage === "planning" || book?.stage === "writing") && !book?.paused);
  useEffect(() => {
    const t = setInterval(load, book?.running ? 1500 : active ? 5000 : 20000);
    return () => clearInterval(t);
  }, [load, active, book?.running]);
  useEffect(() => {
    if (live.current) live.current.scrollTop = live.current.scrollHeight;
  }, [book?.running?.text]);

  const update = (b: Book) => {
    setBook(b);
    onChanged();
  };
  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      const out = await fn();
      if (out && typeof out === "object" && "id" in out) update(out as Book);
      else load();
    } catch (e) {
      setError(errText(e));
    }
  };

  if (!book) return <p className="text-sm text-slate-500">{error ?? "Loading…"}</p>;
  const st = stageText(book);
  const words = book.chapters.reduce((n, c) => n + (c.words ?? 0), 0);
  const hasText = book.chapters.some((c) => c.text || c.image || c.puzzleView);
  const busy = Boolean(book.running);
  const exportUrl = (fmt: string) => `${HARNESS_URL}/api/books/${book.id}/export/${fmt}`;
  const unit = unitOf(book.kind);
  const pdfTrim = trim || book.trim || (book.kind === "picture" ? "8.5x8.5" : book.kind === "puzzle" ? "8.5x11" : "6x9");

  const setCover = async (file: File | undefined) => {
    if (!file) return;
    await act(async () => send<Book>("PATCH", `/api/books/${book.id}`, { cover: await uploadImage(file) }));
  };
  const makePdf = async () => {
    setPdf({ busy: true });
    try {
      const out = await send<{ name: string }>("POST", `/api/books/${book.id}/pdf`, { trim: pdfTrim });
      setPdf({ busy: false, url: fileUrl(out.name, true) });
    } catch (e) {
      setPdf({ busy: false, error: errText(e) });
    }
  };

  return (
    <div className="space-y-5 max-w-3xl">
      <div className="flex gap-4">
        {book.cover ? (
          <img src={imageUrl(book.cover)} alt="Cover" className="w-20 h-28 object-cover rounded border border-slate-700 shrink-0" />
        ) : (
          <div className="w-20 h-28 rounded border border-dashed border-slate-700 shrink-0 flex items-center justify-center text-[10px] text-slate-600 text-center p-1">No cover</div>
        )}
        <div className="flex-1 min-w-0 space-y-1">
          <h2 className="text-xl font-semibold text-slate-100 truncate">{book.title || "Untitled"}</h2>
          {book.subtitle && <p className="text-sm text-slate-400 italic">{book.subtitle}</p>}
          <p className="text-xs text-slate-500">
            {KIND_LABEL[book.kind]}
            {book.puzzle ? ` (${{ logic: "logic grids", mystery: "whodunits", wordsearch: "word searches", sudoku: "sudoku" }[book.puzzle.type]}, ${book.puzzle.difficulty})` : ""}
            {book.play ? ` (${book.play.format === "screen" ? "screenplay" : "stage play"})` : ""} · by {book.author} ·{" "}
            {book.kind === "picture"
              ? `${book.chapters.filter((c) => c.image).length} of ${book.chapterCount} pages illustrated`
              : book.puzzle?.type === "sudoku"
                ? `${book.chapters.filter((c) => c.puzzleView).length} of ${book.chapterCount} puzzles made`
                : `${num(words)} of ~${num(book.chapterCount * book.chapterWords)} words`}
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <span className={`text-[11px] px-2 py-0.5 rounded border ${st.tone}`}>{st.text}</span>
            {book.next && !book.running && !book.paused && <span className="text-[11px] text-slate-500">Next: {book.next} (runs when no card is waiting)</span>}
          </div>
          {book.vaultPath && <p className="text-[11px] text-slate-500" title="Written as Markdown into your vault (the NAS) a few seconds after every change">📓 In your vault: {book.vaultPath}/</p>}
          <label className="inline-block text-[11px] text-cyan-400 hover:text-cyan-300 cursor-pointer pt-1">
            {book.cover ? "Change cover picture" : "Add a cover picture"}
            <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => void setCover(e.target.files?.[0])} />
          </label>
          {book.cover && (
            <button onClick={() => void act(() => send<Book>("PATCH", `/api/books/${book.id}`, { cover: null }))} className="text-[11px] text-slate-500 hover:text-rose-300 ml-3">
              Remove cover
            </button>
          )}
          <CoverOptions book={book} act={act} />
          <label className="flex items-center gap-2 text-[11px] text-slate-400 pt-1" title="Approves the outline by itself; a finished book gets its listing kit and ebook cover, and you're told it's ready for KDP">
            <input type="checkbox" checked={Boolean(book.autopilot)} onChange={(e) => void act(() => send<Book>("PATCH", `/api/books/${book.id}`, { autopilot: e.target.checked }))} />
            Autopilot (to KDP-ready by itself)
          </label>
        </div>
      </div>

      {book.error && <p className="text-xs text-rose-300 rounded border border-rose-900 bg-rose-950/40 px-3 py-2">{book.error}</p>}
      {error && <p className="text-xs text-rose-300">{error}</p>}

      <div className="flex flex-wrap gap-2">
        {book.paused && book.stage !== "done" ? (
          <button onClick={() => void act(() => send<Book>("PATCH", `/api/books/${book.id}`, { paused: false }))} className={primary}>
            Resume
          </button>
        ) : (
          book.stage !== "done" &&
          book.stage !== "review" && (
            <button onClick={() => void act(() => send<Book>("PATCH", `/api/books/${book.id}`, { paused: true }))} className={quiet}>
              {busy ? "Stop and pause" : "Pause"}
            </button>
          )
        )}
        {!busy && !book.chapters.some((c) => c.text && book.kind !== "picture") && book.bible && (
          <>
            <button onClick={() => void act(() => send<Book>("POST", `/api/books/${book.id}/replan`, { what: "outline", force: book.kind === "picture" }))} className={quiet}>
              New outline
            </button>
            <button onClick={() => void act(() => send<Book>("POST", `/api/books/${book.id}/replan`, { what: "bible", force: book.kind === "picture" }))} className={quiet}>
              Plan again from scratch
            </button>
          </>
        )}
        <span className="flex-1" />
        <button
          onClick={() => {
            if (confirm(`Delete “${book.title || "Untitled"}” and everything written for it? This can't be undone.`)) void act(() => send("DELETE", `/api/books/${book.id}`)).then(onGone);
          }}
          className={`${btn} text-slate-500 hover:text-rose-300`}
        >
          Delete
        </button>
      </div>

      {book.running && (
        <section className="rounded border border-cyan-900 bg-slate-950">
          <p className="px-3 py-2 text-xs text-cyan-300 border-b border-cyan-950">
            {book.running.label}… <span className="text-slate-500">({book.running.label.startsWith("Illustrating") ? "picture tool" : (meta?.writer ?? "Writer")})</span>
          </p>
          <div ref={live} className="max-h-64 overflow-y-auto px-3 py-2 text-sm text-slate-300 font-serif leading-relaxed whitespace-pre-wrap">
            {book.running.text || (book.running.label.startsWith("Illustrating") ? "Drawing (about a minute and a half on your graphics card)…" : "Waiting for the first words…")}
          </div>
        </section>
      )}

      {hasText && (
        <section className="rounded border border-slate-800 p-3 space-y-2">
          <h3 className="text-sm font-medium text-slate-200">Download</h3>
          <div className="flex flex-wrap items-center gap-2">
            <a href={exportUrl("epub")} className={primary}>
              EPUB (ebook readers, Kindle, Apple Books)
            </a>
            <a href={exportUrl("md")} className={quiet}>
              Markdown
            </a>
            <span className="w-px h-5 bg-slate-800 mx-1" />
            <select value={pdfTrim} onChange={(e) => setTrim(e.target.value)} className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200" aria-label="Page size">
              {(meta?.trims ?? ["6x9"]).map((t) => (
                <option key={t} value={t}>
                  {trimLabel(t)}
                </option>
              ))}
            </select>
            <button disabled={pdf.busy || meta?.pdf === false} onClick={() => void makePdf()} className={quiet} title={meta?.pdf === false ? "PDFs need the browser sidecar (BROWSER_CDP_URL)" : undefined}>
              {pdf.busy ? "Printing…" : "PDF"}
            </button>
            {pdf.url && (
              <a href={pdf.url} className="text-xs text-cyan-400 hover:text-cyan-300">
                Download PDF
              </a>
            )}
          </div>
          {pdf.error && <p className="text-xs text-rose-300">{pdf.error}</p>}
          <EbookCover book={book} />
          {book.stage !== "done" && <p className="text-[11px] text-slate-500">Downloads include what's done so far.</p>}
        </section>
      )}

      {hasText && <KdpPanel book={book} trims={meta?.trims ?? ["6x9"]} available={meta?.pdf !== false} />}
      {hasText && book.kind !== "puzzle" && <AudiobookPanel book={book} available={Boolean(meta?.voice)} onRefresh={load} />}
      {book.bible && <ListingPanel book={book} onChange={update} />}
      {book.kind !== "puzzle" && <SourcesPanel book={book} onChange={update} busy={busy} />}
      {book.kind === "picture" && book.bible && <ArtPanel key={`${book.art?.style}|${book.art?.characters}`} book={book} onChange={update} busy={busy} />}

      <section className="space-y-2">
        <button onClick={() => (setBible(book.bible), setBibleOpen((o) => !o))} className="text-sm font-medium text-slate-200 hover:text-cyan-300" aria-expanded={bibleOpen}>
          {bibleOpen ? "▾" : "▸"} {book.kind === "novel" || book.kind === "play" ? "Story bible" : book.kind === "picture" ? "Story and characters" : "Book plan"} {book.bible ? "" : "(not written yet)"}
        </button>
        {bibleOpen && (
          <div className="space-y-2">
            <p className="text-[11px] text-slate-500">Everything is written with this in view. Fix names, the ending or the style here and what's written next follows it.</p>
            <textarea value={bible} onChange={(e) => setBible(e.target.value)} rows={16} className={`${input} text-xs font-mono`} />
            <button disabled={busy} onClick={() => void act(() => send<Book>("PATCH", `/api/books/${book.id}`, { bible }))} className={quiet}>
              Save
            </button>
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-medium text-slate-200">
          {book.stage === "review" ? `Outline: edit it, then approve` : `${unit[0].toUpperCase()}${unit.slice(1)}s`} {book.chapters.length ? `(${book.chapters.length})` : ""}
        </h3>
        {!book.chapters.length ? (
          <p className="text-xs text-slate-500">{book.stage === "planning" ? "The outline comes after the plan." : "Nothing here."}</p>
        ) : book.stage === "review" ? (
          <OutlineEditor key={book.updatedAt} book={book} onSaved={update} />
        ) : (
          <div className="rounded border border-slate-800 px-2">
            {book.chapters.map((c, i) => (
              <ChapterRow key={`${i}-${c.title}-${c.words ?? 0}-${c.image ?? ""}`} book={book} ch={c} i={i} busy={busy} onChange={update} />
            ))}
          </div>
        )}
      </section>

      <details className="text-xs text-slate-500">
        <summary className="cursor-pointer hover:text-slate-300">The brief</summary>
        <p className="mt-2 whitespace-pre-wrap text-slate-400">{book.brief}</p>
        <p className="mt-1">
          {[book.genre, book.audience, book.style].filter(Boolean).join(" · ")} · {book.chapterWords} words per {unit === "puzzle" ? "story" : unit}
        </p>
      </details>
    </div>
  );
}

// --- The page ----------------------------------------------------------------------

export default function BooksPage() {
  const proj = useProjects();
  const [list, setList] = useState<ListReply | null>(null);
  const [selected, setSelected] = useState<string | "new" | "research" | null>(null);
  const [prefill, setPrefill] = useState<Concept | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    getJson<ListReply>(`/api/books${proj.query ? `?${proj.query}` : ""}`)
      .then((r) => {
        setList(r);
        setError(null);
      })
      .catch((e) => setError(errText(e)));
  }, [proj.query]);
  useEffect(() => {
    load();
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, [load]);
  // Open the first book (or the form when there are none) once the list arrives
  useEffect(() => {
    if (list && selected === null) setSelected(list.books[0]?.id ?? "new");
  }, [list, selected]);

  return (
    <div className="col-span-3 min-h-0 flex flex-col md:flex-row gap-4">
      <aside className="md:w-72 shrink-0 bg-slate-900 border border-slate-800 rounded-xl overflow-y-auto max-h-72 md:max-h-none">
        <div className="p-3 flex items-center justify-between">
          <h1 className="text-sm font-semibold text-slate-100">Books</h1>
          <div className="flex gap-1.5">
            <button onClick={() => setSelected("research")} className={`${quiet} ${selected === "research" ? "border-cyan-700 text-cyan-300" : ""}`} title="Research what buyers search for on Amazon">
              Find a niche
            </button>
            <button
              onClick={() => {
                setPrefill(null);
                setSelected("new");
              }}
              className={primary}
            >
              + New book
            </button>
          </div>
        </div>
        {list && (
          <p className="px-3 pb-2 text-[11px] text-slate-500">
            Writer: {list.writer} (change it on the Team page)
            {list.vault && (
              <>
                {" · "}
                <button
                  className="text-cyan-400 hover:text-cyan-300"
                  title="Books and plays are written to the vault's Books/ and Plays/ folders after every change; this writes them all now"
                  onClick={() =>
                    void send<{ written: number; failed: string[] }>("POST", "/api/books/vault").then(
                      (r) => alert(`${r.written} written to your vault (Books/ and Plays/).${r.failed.length ? `\n\nFailed:\n${r.failed.join("\n")}` : ""}`),
                      (e) => setError(errText(e)),
                    )
                  }
                >
                  Save all to vault
                </button>
              </>
            )}
          </p>
        )}
        {error && <p className="px-3 text-xs text-rose-300">{error}</p>}
        {list?.books.map((b) => {
          const st = stageText(b);
          return (
            <button
              key={b.id}
              onClick={() => setSelected(b.id)}
              className={`w-full text-left px-3 py-2.5 border-t border-slate-800/70 space-y-1.5 ${selected === b.id ? "bg-cyan-950/40" : "hover:bg-slate-900"}`}
            >
              <div className="flex items-center gap-2">
                <span className="flex-1 text-sm text-slate-200 truncate">{b.title || b.brief.slice(0, 50)}</span>
                <span className="text-[10px] text-slate-500 uppercase">{KIND_LABEL[b.kind]}</span>
              </div>
              <Progress value={b.kind === "picture" || b.kind === "puzzle" ? b.written : b.words} max={b.kind === "picture" || b.kind === "puzzle" ? b.chapterTotal : b.target} />
              <div className="flex justify-between text-[11px]">
                <span className={st.tone.split(" ").find((c) => c.startsWith("text-"))}>{b.running ?? st.text}</span>
                <span className="text-slate-500">
                  {b.written}/{b.chapterTotal || "?"} {b.kind === "picture" ? "pp" : b.kind === "puzzle" ? "pz" : "ch"}
                  {b.kind === "novel" || b.kind === "ebook" || b.kind === "play" ? ` · ${num(b.words)} w` : ""}
                </span>
              </div>
            </button>
          );
        })}
        {list && !list.books.length && <p className="px-3 py-2 text-xs text-slate-500">No books yet.</p>}
      </aside>
      <main className="flex-1 min-w-0 bg-slate-900 border border-slate-800 rounded-xl overflow-y-auto p-4 md:p-6">
        {selected === "research" ? (
          <BookResearch
            onStart={(c) => {
              setPrefill(c);
              setSelected("new");
            }}
          />
        ) : selected === "new" ? (
          <NewBook
            key={prefill?.title ?? "blank"}
            initial={prefill}
            pictures={list?.pictures !== false}
            onMade={(id) => {
              setSelected(id);
              load();
            }}
            onCancel={() => setSelected(list?.books[0]?.id ?? null)}
          />
        ) : selected ? (
          <BookView
            key={selected}
            id={selected}
            meta={list}
            onGone={() => {
              setSelected(null);
              load();
            }}
            onChanged={load}
          />
        ) : null}
      </main>
    </div>
  );
}
