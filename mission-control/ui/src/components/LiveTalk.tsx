// Live talk: a spoken call with Jarvis. The page listens all the time (with the browser's echo
// cancellation), works out when you start and stop talking, sends each thing you say to
// Whisper, and plays Jarvis's answer sentence by sentence as it arrives. Talk over him and he
// stops. Bigger jobs go on the board; he says the headline when one finishes. Hangs up after
// two minutes of quiet. See src/hq/live.ts in the harness.
import { useCallback, useEffect, useRef, useState } from "react";
import { HARNESS_URL, authHeaders } from "../config";

type Phase = "off" | "starting" | "listening" | "hearing" | "thinking" | "speaking";
interface Line {
  who: "you" | "jarvis" | "note";
  text: string;
}
type LiveEvent = { type: "heard" | "status" | "confirm" | "done" | "error"; text: string } | { type: "say"; text: string; audio: string } | { type: "card"; id: string; title: string };

const HANGUP_MS = 120_000;
const END_SILENCE_MS = 750;
const MAX_UTTERANCE_MS = 20_000;

/** 16 kHz mono 16-bit WAV from float samples at `rate`. */
function wav16k(chunks: Float32Array[], rate: number): Blob {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const ratio = rate / 16000;
  const out = new Int16Array(Math.floor(total / ratio));
  let i = 0;
  let pos = 0;
  const all = new Float32Array(total);
  for (const c of chunks) {
    all.set(c, pos);
    pos += c.length;
  }
  for (; i < out.length; i++) {
    // Average the samples that fall into this output sample (a simple low-pass)
    const a = Math.floor(i * ratio);
    const b = Math.min(all.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let k = a; k < b; k++) sum += all[k];
    const v = Math.max(-1, Math.min(1, sum / Math.max(1, b - a)));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  const buf = new ArrayBuffer(44 + out.length * 2);
  const dv = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((ch, k) => dv.setUint8(o + k, ch.charCodeAt(0)));
  str(0, "RIFF");
  dv.setUint32(4, 36 + out.length * 2, true);
  str(8, "WAVEfmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, 16000, true);
  dv.setUint32(28, 32000, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  str(36, "data");
  dv.setUint32(40, out.length * 2, true);
  new Int16Array(buf, 44).set(out);
  return new Blob([buf], { type: "audio/wav" });
}

const b64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1] ?? "");
    r.onerror = () => reject(new Error("Couldn't read the recording"));
    r.readAsDataURL(blob);
  });

async function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${HARNESS_URL}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...authHeaders() }, body: JSON.stringify(body), signal });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `${res.status}`);
  return data as T;
}

export default function LiveTalk() {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>("off");
  const [lines, setLines] = useState<Line[]>([]);
  const [status, setStatus] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);

  // Everything the audio callbacks touch lives in refs (they run outside React)
  const r = useRef({
    session: "",
    ctx: null as AudioContext | null,
    stream: null as MediaStream | null,
    node: null as ScriptProcessorNode | null,
    floor: 0.004,
    loud: 0,
    quietMs: 0,
    talking: false,
    chunks: [] as Float32Array[],
    preroll: [] as Float32Array[],
    startedAt: 0,
    sources: new Set<AudioBufferSourceNode>(),
    nextStart: 0,
    turn: null as AbortController | null,
    asking: false,
    muted: false,
    busyHearing: false,
    lastActive: 0,
    news: 0 as number | ReturnType<typeof setInterval>,
  });

  const note = useCallback((who: Line["who"], text: string) => setLines((l) => [...l.slice(-7), { who, text }]), []);
  const playing = () => r.current.sources.size > 0;
  const settle = useCallback(() => {
    const s = r.current;
    setPhase(s.talking ? "hearing" : playing() ? "speaking" : s.turn ? "thinking" : "listening");
  }, []);

  const stopAudio = useCallback(() => {
    const s = r.current;
    s.sources.forEach((src) => {
      try {
        src.stop();
      } catch {
        /* already stopped */
      }
    });
    s.sources.clear();
    s.nextStart = 0;
  }, []);

  const play = useCallback(
    async (audio: string) => {
      const s = r.current;
      if (!s.ctx || !audio) return;
      const bytes = Uint8Array.from(atob(audio), (c) => c.charCodeAt(0));
      const buf = await s.ctx.decodeAudioData(bytes.buffer);
      const src = s.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(s.ctx.destination);
      const at = Math.max(s.ctx.currentTime + 0.02, s.nextStart);
      src.start(at);
      s.nextStart = at + buf.duration;
      s.sources.add(src);
      s.lastActive = Date.now();
      src.onended = () => {
        s.sources.delete(src);
        s.lastActive = Date.now();
        settle();
      };
      settle();
    },
    [settle],
  );

  /** Sends what was said and plays the answer as it streams in. */
  const turn = useCallback(
    async (text: string) => {
      const s = r.current;
      // Answering Jarvis's yes/no question: the turn that asked keeps going, so this one runs beside it
      const answering = s.asking;
      if (answering) {
        s.asking = false;
        setAsking(null);
      } else {
        s.turn?.abort();
      }
      const ctl = new AbortController();
      if (!answering) s.turn = ctl;
      settle();
      try {
        const res = await fetch(`${HARNESS_URL}/api/live/turn`, { method: "POST", headers: { "Content-Type": "application/json", ...authHeaders() }, body: JSON.stringify({ session: s.session, text }), signal: ctl.signal });
        if (!res.ok || !res.body) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `${res.status}`);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let said = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const e = JSON.parse(line) as LiveEvent;
            if (e.type === "say") {
              said = said ? `${said} ${e.text}` : e.text;
              void play(e.audio);
            } else if (e.type === "status") setStatus(e.text);
            else if (e.type === "confirm") {
              s.asking = true;
              setAsking(e.text);
            } else if (e.type === "card") note("note", `On the board: ${e.title}`);
            else if (e.type === "error") setError(e.text);
          }
        }
        if (said) note("jarvis", said);
      } catch (e) {
        if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (s.turn === ctl) s.turn = null;
        setStatus("");
        settle();
      }
    },
    [note, play, settle],
  );

  const hear = useCallback(
    async (chunks: Float32Array[], rate: number) => {
      const s = r.current;
      s.busyHearing = true;
      try {
        const audio = await b64(wav16k(chunks, rate));
        const { text } = await post<{ text: string }>("/api/live/hear", { audio });
        if (!text) return;
        note("you", text);
        void turn(text);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        s.busyHearing = false;
        settle();
      }
    },
    [note, settle, turn],
  );

  const hangup = useCallback(() => {
    const s = r.current;
    stopAudio();
    s.turn?.abort();
    s.turn = null;
    s.node?.disconnect();
    s.stream?.getTracks().forEach((t) => t.stop());
    void s.ctx?.close();
    clearInterval(s.news as number);
    if (s.session) void post("/api/live/hangup", { session: s.session }).catch(() => {});
    Object.assign(s, { ctx: null, stream: null, node: null, talking: false, chunks: [], asking: false, session: "" });
    setAsking(null);
    setPhase("off");
  }, [stopAudio]);

  const start = useCallback(async () => {
    setError(null);
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setError("The microphone only works on http://localhost or an https address. Open Mission Control on this PC, or through an https link.");
      return;
    }
    setPhase("starting");
    try {
      const st = await fetch(`${HARNESS_URL}/api/live/status`).then((x) => x.json() as Promise<{ ready: boolean; error?: string | null }>);
      if (!st.ready) throw new Error(st.error || "The voice service isn't ready");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const node = ctx.createScriptProcessor(2048, 1, 1);
      const s = r.current;
      Object.assign(s, { session: crypto.randomUUID(), ctx, stream, node, floor: 0.004, loud: 0, quietMs: 0, talking: false, chunks: [], preroll: [], lastActive: Date.now(), nextStart: 0 });
      const frameMs = (2048 / ctx.sampleRate) * 1000;
      node.onaudioprocess = (ev) => {
        const data = new Float32Array(ev.inputBuffer.getChannelData(0));
        if (s.muted) return;
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        const rms = Math.sqrt(sum / data.length);
        // While Jarvis talks, only clearly louder speech counts (what echo cancellation leaves of him doesn't)
        const thr = playing() ? Math.max(0.035, s.floor * 6) : Math.max(0.012, s.floor * 3);
        if (!s.talking) {
          if (rms < thr) s.floor = s.floor * 0.95 + rms * 0.05;
          s.preroll = [...s.preroll.slice(-5), data];
          s.loud = rms > thr ? s.loud + 1 : 0;
          if (s.loud >= 3) {
            // Speech: talk over Jarvis and he stops (but a yes/no answer lets his question's turn finish)
            s.talking = true;
            s.chunks = [...s.preroll];
            s.startedAt = Date.now();
            s.quietMs = 0;
            s.lastActive = Date.now();
            if (playing()) stopAudio();
            if (s.turn && !s.asking) {
              s.turn.abort();
              s.turn = null;
              void post("/api/live/cancel", { session: s.session }).catch(() => {});
            }
            settle();
          }
          return;
        }
        s.chunks.push(data);
        s.quietMs = rms < thr * 0.7 ? s.quietMs + frameMs : 0;
        if (s.quietMs >= END_SILENCE_MS || Date.now() - s.startedAt > MAX_UTTERANCE_MS) {
          const chunks = s.chunks;
          s.talking = false;
          s.chunks = [];
          s.loud = 0;
          s.lastActive = Date.now();
          // Under half a second of sound is a cough or a click
          if ((chunks.length - s.quietMs / frameMs) * frameMs > 450) void hear(chunks, ctx.sampleRate);
          settle();
        }
      };
      src.connect(node);
      node.connect(ctx.destination); // ScriptProcessor only runs when connected; it outputs silence
      // Finished cards come back as spoken news; and a quiet call hangs up
      s.news = setInterval(() => {
        if (!s.session) return;
        if (Date.now() - s.lastActive > HANGUP_MS && !s.talking && !playing() && !s.turn && !s.busyHearing) {
          note("note", "Hung up after two minutes of quiet.");
          hangup();
          return;
        }
        fetch(`${HARNESS_URL}/api/live/news?session=${s.session}`, { headers: authHeaders() })
          .then((x) => x.json() as Promise<{ news?: { text: string; audio: string }[] }>)
          .then((d) =>
            (d.news ?? []).forEach((n) => {
              note("jarvis", n.text);
              void play(n.audio);
            }),
          )
          .catch(() => {});
      }, 4000);
      setPhase("listening");
      note("note", "Listening. Say hello. Talk over Jarvis to interrupt him.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      hangup();
    }
  }, [hangup, hear, note, play, settle, stopAudio]);

  useEffect(() => {
    r.current.muted = muted;
  }, [muted]);
  useEffect(() => () => hangup(), [hangup]);

  const orb: Record<Phase, string> = {
    off: "scale-90 opacity-60",
    starting: "animate-pulse",
    listening: "live-breathe",
    hearing: "scale-110 shadow-[0_0_60px_rgba(34,211,238,0.9)]",
    thinking: "live-think",
    speaking: "live-speak",
  };
  const label: Record<Phase, string> = { off: "Off", starting: "Starting…", listening: "Listening", hearing: "Hearing you…", thinking: "Thinking…", speaking: "Speaking" };

  return (
    <>
      <style>{`
        @keyframes live-breathe { 0%,100% { transform: scale(0.96); box-shadow: 0 0 24px rgba(34,211,238,.35) } 50% { transform: scale(1.02); box-shadow: 0 0 40px rgba(34,211,238,.6) } }
        @keyframes live-think { 0%,100% { box-shadow: 0 0 20px rgba(168,85,247,.5) } 50% { box-shadow: 0 0 60px rgba(168,85,247,.95) } }
        @keyframes live-speak { 0%,100% { transform: scale(1); box-shadow: 0 0 40px rgba(34,211,238,.7) } 50% { transform: scale(1.08); box-shadow: 0 0 80px rgba(34,211,238,1) } }
        .live-breathe { animation: live-breathe 3.2s ease-in-out infinite }
        .live-think { animation: live-think 1s ease-in-out infinite }
        .live-speak { animation: live-speak .5s ease-in-out infinite }
      `}</style>
      <button
        onClick={() => setOpen(true)}
        className={`fixed right-4 bottom-24 md:bottom-6 z-40 rounded-full px-4 py-3 text-sm font-medium shadow-lg shadow-black/60 border ${phase === "off" ? "bg-slate-900 border-slate-700 text-slate-200 hover:bg-slate-800" : "bg-cyan-700 border-cyan-500 text-white"}`}
        title="Talk with Jarvis out loud"
      >
        🎙 {phase === "off" ? "Live" : label[phase]}
      </button>
      {open && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4" onClick={() => phase === "off" && setOpen(false)}>
          <div className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-950 p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 className="text-slate-100 font-semibold">Live talk with Jarvis</h2>
              <button onClick={() => setOpen(false)} className="text-slate-500 hover:text-slate-300 text-sm" title={phase === "off" ? "Close" : "Hide (the call keeps going)"}>
                {phase === "off" ? "Close" : "Hide"}
              </button>
            </div>
            <div className="flex flex-col items-center gap-3 py-2">
              <div className={`h-36 w-36 rounded-full border-4 border-slate-300/40 bg-[radial-gradient(circle_at_40%_35%,#a5f3fc,#0891b2_45%,#083344_75%)] transition-transform duration-200 ${orb[phase]}`} />
              <p className="text-sm text-cyan-300">{muted && phase !== "off" ? "Muted" : label[phase]}</p>
              {status && <p className="text-[11px] text-slate-400 truncate max-w-full">🔧 {status}</p>}
              {asking && <p className="text-xs text-amber-300 text-center">Waiting for your yes or no: {asking}</p>}
            </div>
            <div className="space-y-1 max-h-48 overflow-y-auto text-sm">
              {lines.map((l, i) => (
                <p key={i} className={l.who === "you" ? "text-slate-200" : l.who === "jarvis" ? "text-cyan-200" : "text-[11px] text-slate-500"}>
                  {l.who === "you" ? "You: " : l.who === "jarvis" ? "Jarvis: " : ""}
                  {l.text}
                </p>
              ))}
            </div>
            {error && <p className="text-xs text-rose-300">{error}</p>}
            <div className="flex items-center justify-center gap-3">
              {phase === "off" ? (
                <button onClick={() => void start()} className="px-5 py-2 rounded-full bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-medium">
                  Start talking
                </button>
              ) : (
                <>
                  <button onClick={() => setMuted((m) => !m)} className="px-4 py-2 rounded-full border border-slate-600 text-slate-200 text-sm hover:bg-slate-800">
                    {muted ? "Unmute" : "Mute"}
                  </button>
                  <button onClick={hangup} className="px-5 py-2 rounded-full bg-rose-700 hover:bg-rose-600 text-white text-sm font-medium">
                    Hang up
                  </button>
                </>
              )}
            </div>
            <p className="text-[11px] text-slate-500 text-center">Local voice: Whisper hears you and Kokoro speaks, all on this PC. Things that change something are asked out loud first; bigger jobs go on the board.</p>
          </div>
        </div>
      )}
    </>
  );
}
