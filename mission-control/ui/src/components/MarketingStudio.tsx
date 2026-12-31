import { useCallback, useEffect, useRef, useState } from "react";
import { getJson, send, uploadPdf } from "../api";
import { HARNESS_URL } from "../config";

// The Marketing half of the Studio page: a YouTube video, a recording, a web page or a text
// becomes show notes, posts, an email, a blog post, quote cards and short captioned clips.
// Everything is a draft to read, change, copy and download; nothing is posted from here.

interface Quote {
  id: string;
  text: string;
  start?: number;
  card?: string;
}
interface Clip {
  id: string;
  start: number;
  end: number;
  title: string;
  hook: string;
  why?: string;
}
interface Draft {
  notes?: { title: string; summary: string; description: string; takeaways: string[]; people: string[]; resources: string[] };
  chapters: { time: number; title: string }[];
  quotes: Quote[];
  clips: Clip[];
  hooks: string[];
  posts: { platform: string; text: string }[];
  email?: { subject: string; preview: string; body: string };
  blog?: { title: string; description: string; body: string };
  seo?: { title: string; description: string; keywords: string[] };
}
interface Summary {
  id: string;
  title: string;
  stage: "listening" | "writing" | "done";
  paused: boolean;
  error?: string;
  next: string | null;
  done: number;
  steps: number;
}
interface Pack extends Omit<Summary, "running"> {
  source: { kind: string; name: string; author?: string; origin?: string; duration?: number; language?: string };
  speaker: string;
  draft: Draft;
  finished: string[];
  warnings: string[];
  clipJobs: string[];
  words: number;
  canClip: boolean;
  youtubeDescription: string;
  running: { label: string } | null;
}
interface Listing {
  packs: Summary[];
  writer: string;
  studio: boolean;
  platforms: { id: string; label: string; limit: number }[];
}
interface StudioJob {
  id: string;
  type: string;
  status: string;
  progress: string;
  error?: string;
  result?: { message: string; files: string[] };
}

const RECORDING = /\.(mp3|m4a|wav|flac|ogg|mp4|mov|mkv|webm|avi|m4v)$/i;
const FOLDER = "recordings";
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^\d+ /, "").replace(/^\{"error":"(.*)"\}$/, "$1");
const input = "w-full bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-sm text-slate-200 focus:outline-none focus:border-cyan-500";
const btn = "px-3 py-1.5 rounded text-xs font-medium disabled:opacity-50";
const primary = `${btn} bg-cyan-600 hover:bg-cyan-500 text-white`;
const quiet = `${btn} border border-slate-700 text-slate-300 hover:bg-slate-800`;
const link = "text-[11px] text-cyan-400 hover:text-cyan-300 disabled:opacity-50";
const chip = (on: boolean) => `${btn} border ${on ? "border-cyan-600 bg-cyan-950 text-cyan-300" : "border-slate-700 text-slate-400 hover:bg-slate-800"}`;
const fileUrl = (rel: string, download = false) => `${HARNESS_URL}/api/studio/files/${rel.split("/").map(encodeURIComponent).join("/")}${download ? "?download=1" : ""}`;

const clock = (t: number) => {
  const s = Math.max(0, Math.round(t));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(s % 60).padStart(2, "0")}`;
};
/** "1:02:05", "2:05" or "125" in seconds; NaN when it's none of them */
const seconds = (v: string) => (/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(v.trim()) ? v.trim().split(":").reduce((n, x) => n * 60 + Number(x), 0) : NaN);

const readFile = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`Couldn't read ${file.name}`));
    r.readAsDataURL(file);
  });

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block text-xs text-slate-400">
      {label}
      <div className="mt-1">{children}</div>
    </label>
  );
}

function Copy({ text }: { text: string }) {
  const [said, setSaid] = useState("Copy");
  return (
    <button
      type="button"
      className={link}
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => setSaid("Copied"),
          () => setSaid("Couldn't copy"),
        )
      }
      onBlur={() => setSaid("Copy")}
    >
      {said}
    </button>
  );
}

/** A text box as tall as its text. */
function Text({ value, onChange, label, disabled }: { value: string; onChange: (v: string) => void; label: string; disabled: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(520, el.scrollHeight + 2)}px`;
  }, [value]);
  return <textarea ref={ref} value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} disabled={disabled} rows={2} className={`${input} leading-relaxed`} />;
}

function Section({ title, copy, onRedo, busy, children }: { title: string; copy?: string; onRedo?: () => void; busy: boolean; children: React.ReactNode }) {
  return (
    <section className="rounded border border-slate-800 p-3 space-y-2">
      <div className="flex items-center gap-3">
        <h4 className="flex-1 text-sm font-medium text-slate-200">{title}</h4>
        {copy && <Copy text={copy} />}
        {onRedo && (
          <button type="button" disabled={busy} onClick={onRedo} className={link}>
            Write again
          </button>
        )}
      </div>
      {children}
    </section>
  );
}

function NewPack({ info, voice, onMade }: { info: Listing; voice: boolean; onMade: (id: string) => void }) {
  const [from, setFrom] = useState<"link" | "recording" | "document" | "text">("link");
  const [f, setF] = useState({ url: "", text: "", title: "", speaker: "", audience: "", names: "", cta: "", website: "" });
  const [listen, setListen] = useState(true);
  const [media, setMedia] = useState<{ name: string; path: string }[]>([]);
  const [file, setFile] = useState("");
  const [doc, setDoc] = useState<File | null>(null);
  const [platforms, setPlatforms] = useState<string[]>(["x", "linkedin", "facebook", "instagram"]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const video = /(?:youtube\.com|youtu\.be)\//i.test(f.url);

  const loadMedia = useCallback(() => {
    getJson<{ media: { folder: string; files: { name: string; path: string }[] }[] }>("/api/studio/media")
      .then((r) => setMedia(r.media.flatMap((m) => m.files.filter((x) => RECORDING.test(x.name)).map((x) => ({ name: m.folder === FOLDER ? x.name : `${m.folder}/${x.name}`, path: x.path })))))
      .catch(() => {});
  }, []);
  useEffect(loadMedia, [loadMedia]);

  const upload = async (picked: File | undefined) => {
    if (!picked) return;
    if (!RECORDING.test(picked.name)) return setMsg(`${picked.name}: use an audio or video file`);
    if (picked.size > 200 * 1024 * 1024) return setMsg(`${picked.name} is over 200 MB; an MP3 of the sound is enough for the writing`);
    setBusy(true);
    setMsg(`Uploading ${picked.name}…`);
    try {
      const saved = await send<{ path: string }>("POST", "/api/studio/media", { folder: FOLDER, filename: picked.name, data: await readFile(picked) });
      loadMedia();
      setFile(saved.path);
      setMsg(null);
    } catch (e) {
      setMsg(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const go = async () => {
    setBusy(true);
    setMsg(from === "link" && !video ? "Reading the page…" : null);
    try {
      let source: Record<string, unknown>;
      if (from === "link") source = { kind: "url", url: f.url.trim(), listen: voice && listen };
      else if (from === "recording") source = { kind: "media", path: file };
      else if (from === "text") source = { kind: "text", text: f.text, name: f.title };
      else if (doc && /\.pdf$/i.test(doc.name)) source = { kind: "pdf", upload: (await uploadPdf(doc)).id, name: doc.name.replace(/\.pdf$/i, "") };
      else if (doc) source = { kind: "docx", data: await readFile(doc), name: doc.name.replace(/\.docx$/i, "") };
      else return;
      const { title, speaker, audience, names, cta, website } = f;
      const p = await send<{ id: string }>("POST", "/api/packs", { source, title, speaker, audience, names, cta, website, platforms });
      onMade(p.id);
    } catch (e) {
      setMsg(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const ready = from === "link" ? /^https?:\/\/\S+\.\S+/i.test(f.url.trim()) : from === "recording" ? Boolean(file) && voice : from === "document" ? Boolean(doc) : f.text.trim().length >= 400;
  return (
    <div className="space-y-3 max-w-3xl">
      <section className="rounded border border-slate-800 p-3 space-y-3">
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Make it from">
          {([["link", "A link"], ["recording", "A recording"], ["document", "PDF or Word"], ["text", "Paste text"]] as const).map(([k, label]) => (
            <button key={k} role="tab" aria-selected={from === k} onClick={() => setFrom(k)} className={chip(from === k)}>
              {label}
            </button>
          ))}
        </div>
        {from === "link" && (
          <>
            <input value={f.url} onChange={set("url")} className={input} aria-label="Link" placeholder="https://www.youtube.com/watch?v=… or a web page" />
            {video && (
              <label className="flex items-start gap-2 text-xs text-slate-400">
                <input type="checkbox" checked={voice && listen} disabled={!voice} onChange={(e) => setListen(e.target.checked)} className="mt-0.5" />
                Listen to it rather than use YouTube's captions (English only): about 2 minutes more for an hour's video, and usually far more complete
              </label>
            )}
          </>
        )}
        {from === "recording" && (
          <div className="flex flex-wrap items-center gap-2">
            <select value={file} onChange={(e) => setFile(e.target.value)} className={`${input} sm:w-80`} aria-label="Recording">
              <option value="">{media.length ? "Pick a recording…" : "None yet: upload one"}</option>
              {media.map((m) => (
                <option key={m.path} value={m.path}>
                  {m.name}
                </option>
              ))}
            </select>
            <label className={`${quiet} cursor-pointer`}>
              Upload a recording
              <input type="file" accept="audio/*,video/*,.mkv" className="hidden" disabled={busy} onChange={(e) => void upload(e.target.files?.[0])} />
            </label>
            {!voice && <p className="text-xs text-amber-300">Recordings need the voice service: docker compose up -d voice.</p>}
          </div>
        )}
        {from === "document" && <input type="file" accept=".pdf,.docx" aria-label="Document" onChange={(e) => setDoc(e.target.files?.[0] ?? null)} className="text-xs text-slate-300" />}
        {from === "text" && <textarea value={f.text} onChange={set("text")} rows={8} className={input} aria-label="Text" placeholder="An article, a transcript, your notes (at least a few paragraphs)" />}
        {(from === "link" || from === "recording") && <p className="text-[11px] text-slate-500">Only use videos and recordings that are yours or that you have permission to reuse. Recordings and clip captions work in English.</p>}
      </section>

      <div className="grid sm:grid-cols-2 gap-3">
        <Field label="Title (blank: the source's own)">
          <input value={f.title} onChange={set("title")} className={input} />
        </Field>
        <Field label="Who is speaking">
          <input value={f.speaker} onChange={set("speaker")} className={input} placeholder="Named in the text and on quote cards" />
        </Field>
        <Field label="What readers should do">
          <input value={f.cta} onChange={set("cta")} className={input} placeholder="Join the newsletter" />
        </Field>
        <Field label="Address to send them to">
          <input value={f.website} onChange={set("website")} className={input} placeholder="https://" />
        </Field>
      </div>
      <Field label="Who it's for and how it should sound">
        <input value={f.audience} onChange={set("audience")} className={input} placeholder="Indie game developers; friendly, a bit dry" />
      </Field>
      <Field label="Names and terms to spell right">
        <input value={f.names} onChange={set("names")} className={input} placeholder="Enceladus, Zooniverse, AI4Mars" />
      </Field>
      <div>
        <p className="text-xs text-slate-400 mb-1">Posts for</p>
        <div className="flex flex-wrap gap-1.5">
          {info.platforms.map((p) => {
            const on = platforms.includes(p.id);
            return (
              <button key={p.id} aria-pressed={on} onClick={() => setPlatforms((all) => (on ? all.filter((x) => x !== p.id) : [...all, p.id]))} className={chip(on)}>
                {p.label}
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button disabled={busy || !ready} onClick={() => void go()} className={primary}>
          Write the pack
        </button>
        <span className="text-[11px] text-slate-500">Written by {info.writer} between cards, in about 5 minutes for a one-hour talk.</span>
      </div>
      {msg && <p className="text-xs text-slate-300">{msg}</p>}
    </div>
  );
}

function ClipRow({ clip, on, onToggle, onChange, onRemove, disabled }: { clip: Clip; on: boolean; onToggle: () => void; onChange: (c: Clip) => void; onRemove: () => void; disabled: boolean }) {
  const [a, setA] = useState(clock(clip.start));
  const [z, setZ] = useState(clock(clip.end));
  // "Undo them", or an edit saved with a rounded time
  useEffect(() => setA(clock(clip.start)), [clip.start]);
  useEffect(() => setZ(clock(clip.end)), [clip.end]);
  const time = (v: string, k: "start" | "end") => {
    const s = seconds(v);
    if (Number.isNaN(s)) return k === "start" ? setA(clock(clip.start)) : setZ(clock(clip.end));
    if (s !== Math.round(clip[k])) onChange({ ...clip, [k]: s });
  };
  const len = clip.end - clip.start;
  return (
    <li className="rounded border border-slate-800 p-2 space-y-1.5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
        <input type="checkbox" checked={on} onChange={onToggle} aria-label={`Cut ${clip.title}`} />
        <input value={a} disabled={disabled} onChange={(e) => setA(e.target.value)} onBlur={() => time(a, "start")} aria-label="Start" className={`${input} !w-20`} />
        to
        <input value={z} disabled={disabled} onChange={(e) => setZ(e.target.value)} onBlur={() => time(z, "end")} aria-label="End" className={`${input} !w-20`} />
        <span className={len < 3 || len > 90 ? "text-rose-300" : ""}>{Math.round(len)} s</span>
        <input value={clip.title} disabled={disabled} onChange={(e) => onChange({ ...clip, title: e.target.value })} aria-label="Clip title" className={`${input} flex-1 min-w-40`} />
        <button type="button" disabled={disabled} onClick={onRemove} className="text-[11px] text-slate-500 hover:text-rose-300">
          Remove
        </button>
      </div>
      <input value={clip.hook} disabled={disabled} onChange={(e) => onChange({ ...clip, hook: e.target.value })} aria-label="Headline on the clip" placeholder="Headline shown on the clip" className={input} />
      {clip.why && <p className="text-[11px] text-slate-500">{clip.why}</p>}
    </li>
  );
}

function PackView({ id, info, jobs, onJob, onChange, onGone }: { id: string; info: Listing; jobs: StudioJob[]; onJob: () => void; onChange: () => void; onGone: () => void }) {
  const [pack, setPack] = useState<Pack | null>(null);
  const [d, setD] = useState<Draft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [skip, setSkip] = useState<Set<string>>(new Set());
  const [aspects, setAspects] = useState<string[]>(["9:16"]);
  const [captions, setCaptions] = useState("highlight");
  const [hook, setHook] = useState(true);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  const take = useCallback((p: Pack) => {
    setPack(p);
    if (!dirtyRef.current) setD(p.draft);
  }, []);
  const load = useCallback(() => getJson<Pack>(`/api/packs/${id}`).then(take, (e) => setMsg(errText(e))), [id, take]);
  // A paused pack is still busy until the step it was on ends
  const going = Boolean(pack && (pack.running || (pack.stage !== "done" && !pack.paused)));
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!going) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [going, load]);

  if (!pack || !d) return <p className="text-xs text-slate-500">{msg ?? "Loading…"}</p>;

  const edit = (change: Partial<Draft>) => {
    setD({ ...d, ...change });
    setDirty(true);
  };
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      onChange();
    } catch (e) {
      setMsg(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    const p = await send<Pack>("PATCH", `/api/packs/${id}`, { draft: d });
    dirtyRef.current = false;
    setDirty(false);
    take(p);
  };
  const saved = async () => {
    if (dirtyRef.current) await save();
  };
  const redo = (part: string) => () => void act(async () => {
    await saved();
    take(await send<Pack>("POST", `/api/packs/${id}/redo`, { part }));
  });
  const picked = d.clips.filter((c) => !skip.has(c.id));
  const cut = () =>
    act(async () => {
      await saved();
      await send("POST", `/api/packs/${id}/clips`, { clips: picked.map((c) => c.id), aspects, captions, hook });
      setMsg("Cutting: about a minute a clip. The videos appear here and in the Jobs list.");
      onJob();
      await load();
    });
  const locked = busy || going;
  const mine = jobs.filter((j) => pack.clipJobs.includes(j.id));
  const videos = mine.flatMap((j) => j.result?.files.filter((x) => /\.mp4$/i.test(x)) ?? []);
  const joined = (v: string) => v.split("\n");

  return (
    <div className="space-y-3 max-w-4xl">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex-1 min-w-0">
          <h3 className="text-lg font-semibold text-slate-100">{pack.title}</h3>
          <p className="text-xs text-slate-500">
            {pack.source.origin ? (
              <a href={pack.source.origin} target="_blank" rel="noreferrer" className="hover:text-slate-300 underline">
                {pack.source.author || pack.source.name || pack.source.origin}
              </a>
            ) : (
              pack.source.name
            )}
            {pack.source.duration ? ` · ${clock(pack.source.duration)}` : ""}
            {pack.words ? ` · ${pack.words.toLocaleString()} words` : ""}
          </p>
        </div>
        {pack.finished.length > 0 && (
          <a href={`${HARNESS_URL}/api/packs/${id}/export/zip`} className={quiet}>
            Download everything
          </a>
        )}
        {pack.stage !== "done" && (
          <button disabled={busy} onClick={() => void act(async () => take(await send<Pack>("PATCH", `/api/packs/${id}`, { paused: !pack.paused })))} className={quiet}>
            {pack.paused ? (pack.error ? "Try again" : "Continue") : "Pause"}
          </button>
        )}
        <button
          disabled={busy}
          onClick={() => {
            if (window.confirm(`Delete the pack “${pack.title}”? Its drafts can't be brought back. Clips and cards already made stay in the studio's outputs.`)) void act(() => send("DELETE", `/api/packs/${id}`).then(onGone));
          }}
          className={`${btn} text-slate-500 hover:text-rose-300`}
        >
          Delete
        </button>
      </div>

      {going && (
        <p className="text-xs text-cyan-300">
          {pack.paused ? `Pausing after ${pack.running?.label}…` : pack.stage === "listening" ? `Getting the words${jobs.find((j) => j.type === "recording" && j.status === "running")?.progress ? `: ${jobs.find((j) => j.type === "recording" && j.status === "running")!.progress}` : ""}…` : `${pack.running?.label ?? `Waiting: ${pack.next}`} (${pack.done} of ${pack.steps})…`}
        </p>
      )}
      {pack.error && <p className="text-xs text-rose-300 rounded border border-rose-900 bg-rose-950/40 px-3 py-2">{pack.error}</p>}
      {pack.finished.length > 0 && <p className="text-xs text-slate-400">These are drafts: read them against what was really said before using them.</p>}
      {pack.warnings.length > 0 && (
        <ul className="text-xs text-amber-200 rounded border border-amber-900/60 bg-amber-950/20 px-3 py-2 space-y-0.5">
          {pack.warnings.map((w, i) => (
            <li key={i}>{w}.</li>
          ))}
        </ul>
      )}

      {/* Always there, so the page doesn't jump under the pointer at the first change */}
      <div className="sticky top-0 z-10 flex items-center gap-3 rounded border border-slate-700 bg-slate-900 px-3 py-2">
        <button disabled={busy || !dirty} onClick={() => void act(save)} className={primary}>
          Save changes
        </button>
        <button
          disabled={busy || !dirty}
          onClick={() => {
            setDirty(false);
            setD(pack.draft);
          }}
          className={quiet}
        >
          Undo them
        </button>
        <span className="flex-1 text-xs text-slate-300">{msg}</span>
      </div>

      {pack.canClip && d.clips.length > 0 && (
        <Section title="Clips" busy={locked} onRedo={redo("clips")}>
          <ul className="space-y-2">
            {d.clips.map((c, i) => (
              <ClipRow
                key={c.id}
                clip={c}
                disabled={locked}
                on={!skip.has(c.id)}
                onToggle={() =>
                  setSkip((s) => {
                    const n = new Set(s);
                    if (!n.delete(c.id)) n.add(c.id);
                    return n;
                  })
                }
                onChange={(x) => edit({ clips: d.clips.map((y, k) => (k === i ? x : y)) })}
                onRemove={() => edit({ clips: d.clips.filter((_, k) => k !== i) })}
              />
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            {(["9:16", "1:1", "16:9"] as const).map((a) => (
              <button key={a} aria-pressed={aspects.includes(a)} onClick={() => setAspects((all) => (all.includes(a) ? all.filter((x) => x !== a) : [...all, a]))} className={chip(aspects.includes(a))}>
                {a}
              </button>
            ))}
            <select value={captions} onChange={(e) => setCaptions(e.target.value)} aria-label="Captions" className={`${input} !w-auto`}>
              <option value="highlight">Captions: word highlighted</option>
              <option value="pop">Captions: pop</option>
              <option value="box">Captions: box</option>
              <option value="subtle">Captions: subtle</option>
              <option value="none">No captions</option>
            </select>
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={hook} onChange={(e) => setHook(e.target.checked)} /> Headline
            </label>
            <button disabled={locked || !picked.length || !aspects.length} onClick={() => void cut()} className={primary}>
              Cut {picked.length} clip{picked.length === 1 ? "" : "s"}
            </button>
          </div>
          {mine.filter((j) => j.status !== "done").map((j) => (
            <p key={j.id} className={`text-[11px] ${j.error ? "text-rose-300" : "text-cyan-300"}`}>
              {j.error ?? (j.progress || j.status)}
            </p>
          ))}
          {videos.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {videos.map((v) => (
                <div key={v} className="space-y-1">
                  <video src={fileUrl(v)} controls preload="metadata" className="w-full max-h-72 rounded bg-black" />
                  <a href={fileUrl(v, true)} className={link}>
                    Download
                  </a>
                </div>
              ))}
            </div>
          )}
        </Section>
      )}

      {d.quotes.length > 0 && (
        <Section title="Quotes" busy={locked} copy={d.quotes.map((q) => `“${q.text}”`).join("\n\n")}>
          <ul className="space-y-2">
            {d.quotes.map((q, i) => (
              <li key={q.id} className="flex gap-2 items-start">
                {q.card && (
                  <a href={fileUrl(q.card, true)} title="Download the card">
                    <img src={fileUrl(q.card)} alt="" className="w-20 rounded" />
                  </a>
                )}
                <div className="flex-1">
                  <Text value={q.text} label="Quote" disabled={locked} onChange={(text) => edit({ quotes: d.quotes.map((x, k) => (k === i ? { ...x, text } : x)) })} />
                </div>
                <div className="flex flex-col items-end gap-1 text-[11px] text-slate-500">
                  {q.start !== undefined && <span>{clock(q.start)}</span>}
                  <button type="button" disabled={locked} onClick={() => edit({ quotes: d.quotes.filter((_, k) => k !== i) })} className="hover:text-rose-300">
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {info.studio && (
            <button
              disabled={locked}
              onClick={() =>
                void act(async () => {
                  await saved();
                  take(await send<Pack>("POST", `/api/packs/${id}/cards`));
                })
              }
              className={quiet}
            >
              Make picture cards
            </button>
          )}
        </Section>
      )}

      {d.posts.length > 0 && (
        <Section title="Posts" busy={locked} onRedo={redo("posts")}>
          {d.posts.map((p, i) => {
            const about = info.platforms.find((x) => x.id === p.platform);
            const n = [...p.text].length;
            return (
              <div key={p.platform}>
                <div className="flex items-center gap-3 mb-1 text-[11px]">
                  <span className="text-slate-300">{about?.label ?? p.platform}</span>
                  <span className={`flex-1 ${about && n > about.limit ? "text-rose-300" : "text-slate-500"}`}>
                    {n} of {about?.limit}
                  </span>
                  <Copy text={p.text} />
                </div>
                <Text value={p.text} label={`${about?.label} post`} disabled={locked} onChange={(text) => edit({ posts: d.posts.map((x, k) => (k === i ? { ...x, text } : x)) })} />
              </div>
            );
          })}
        </Section>
      )}

      {d.hooks.length > 0 && (
        <Section title="Hooks" busy={locked} copy={d.hooks.join("\n")} onRedo={redo("hooks")}>
          <Text value={d.hooks.join("\n")} label="Hooks, one a line" disabled={locked} onChange={(v) => edit({ hooks: joined(v) })} />
        </Section>
      )}

      {d.notes && (
        <Section title="Show notes" busy={locked} onRedo={redo("shownotes")}>
          <Field label="Title">
            <input value={d.notes.title} disabled={locked} onChange={(e) => edit({ notes: { ...d.notes!, title: e.target.value } })} className={input} />
          </Field>
          {(["summary", "description"] as const).map((k) => (
            <Field key={k} label={k === "summary" ? "Summary" : "YouTube or podcast description"}>
              <Text value={d.notes![k]} label={k} disabled={locked} onChange={(v) => edit({ notes: { ...d.notes!, [k]: v } })} />
            </Field>
          ))}
          {(["takeaways", "people", "resources"] as const).map((k) => (
            <Field key={k} label={{ takeaways: "Takeaways, one a line", people: "People", resources: "Mentioned" }[k]}>
              <Text value={d.notes![k].join("\n")} label={k} disabled={locked} onChange={(v) => edit({ notes: { ...d.notes!, [k]: joined(v) } })} />
            </Field>
          ))}
          {d.chapters.length > 0 && (
            <div className="text-xs text-slate-400">
              Chapters
              <ul className="mt-1 text-slate-300">
                {d.chapters.map((c, i) => (
                  <li key={i} className="flex gap-2 items-center mb-1">
                    <span className="w-14 text-slate-500">{clock(c.time)}</span>
                    <input value={c.title} disabled={locked} aria-label="Chapter title" onChange={(e) => edit({ chapters: d.chapters.map((x, k) => (k === i ? { ...x, title: e.target.value } : x)) })} className={input} />
                  </li>
                ))}
              </ul>
            </div>
          )}
          {!dirty && pack.youtubeDescription && (
            <p className="text-[11px] text-slate-500">
              Description with chapters, for YouTube: <Copy text={pack.youtubeDescription} />
            </p>
          )}
        </Section>
      )}

      {d.email && (
        <Section title="Email" busy={locked} copy={d.email.body} onRedo={redo("email")}>
          {(["subject", "preview"] as const).map((k) => (
            <Field key={k} label={k === "subject" ? "Subject" : "Preview line"}>
              <input value={d.email![k]} disabled={locked} onChange={(e) => edit({ email: { ...d.email!, [k]: e.target.value } })} className={input} />
            </Field>
          ))}
          <Text value={d.email.body} label="Email" disabled={locked} onChange={(body) => edit({ email: { ...d.email!, body } })} />
        </Section>
      )}

      {d.blog && (
        <Section title="Blog post" busy={locked} copy={`# ${d.blog.title}\n\n${d.blog.body}`} onRedo={redo("blog")}>
          <input value={d.blog.title} aria-label="Blog title" disabled={locked} onChange={(e) => edit({ blog: { ...d.blog!, title: e.target.value } })} className={input} />
          <Text value={d.blog.body} label="Blog post" disabled={locked} onChange={(body) => edit({ blog: { ...d.blog!, body } })} />
        </Section>
      )}

      {d.seo && (
        <Section title="Search listing" busy={locked} copy={`${d.seo.title}\n${d.seo.description}\n${d.seo.keywords.join(", ")}`} onRedo={redo("seo")}>
          <input value={d.seo.title} aria-label="Page title" disabled={locked} onChange={(e) => edit({ seo: { ...d.seo!, title: e.target.value } })} className={input} />
          <Text value={d.seo.description} label="Description" disabled={locked} onChange={(description) => edit({ seo: { ...d.seo!, description } })} />
          <Text value={d.seo.keywords.join("\n")} label="Keywords, one a line" disabled={locked} onChange={(v) => edit({ seo: { ...d.seo!, keywords: joined(v) } })} />
        </Section>
      )}
    </div>
  );
}

export default function MarketingStudio({ voice, jobs, onJob }: { voice: boolean; jobs: StudioJob[]; onJob: () => void }) {
  const [info, setInfo] = useState<Listing | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    getJson<Listing>("/api/packs").then(
      (r) => {
        setInfo(r);
        setError(null);
      },
      (e) => setError(errText(e)),
    );
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [load]);

  if (!info) return <p className="text-xs text-slate-500">{error ?? "Loading…"}</p>;
  const state = (p: Summary) => (p.paused ? "paused" : p.stage === "done" ? "ready" : p.stage === "listening" ? "listening" : `${p.done} of ${p.steps}`);
  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-400">Turns a talk, a podcast or an article into show notes, posts, an email, a blog post, quote cards and short captioned clips. Quotes are checked word for word against the source. Nothing is posted: you read, change, copy and download.</p>
      <div className="flex flex-wrap gap-1.5">
        <button onClick={() => setOpen(null)} aria-pressed={!open} className={chip(!open)}>
          + New pack
        </button>
        {info.packs.map((p) => (
          <button key={p.id} onClick={() => setOpen(p.id)} aria-pressed={open === p.id} className={`${chip(open === p.id)} max-w-72 truncate`}>
            {p.title} <span className="text-slate-500">· {state(p)}</span>
          </button>
        ))}
      </div>
      {open ? (
        <PackView
          key={open}
          id={open}
          info={info}
          jobs={jobs}
          onJob={onJob}
          onChange={load}
          onGone={() => {
            setOpen(null);
            load();
          }}
        />
      ) : (
        <NewPack
          info={info}
          voice={voice}
          onMade={(id) => {
            load();
            onJob();
            setOpen(id);
          }}
        />
      )}
    </div>
  );
}
