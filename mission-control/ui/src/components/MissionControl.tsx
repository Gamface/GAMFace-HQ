import { useEffect, useRef, useState } from "react";
import { PresetPicker } from "./Presets";
import type { AgentStatus, RequestedAgent } from "../../../src/schemas/agent";
import { HARNESS_URL, authHeaders } from "../config";
import { TERMINAL, useAgentStream } from "../useAgentStream";
import Board from "./Board";
import NoticesBar from "./NoticesBar";
import BrowserPane from "./BrowserPane";
import ImageAttach, { imageFiles, useImageUploads } from "./ImageAttach";
import AudioAttach, { useAudioUploads } from "./AudioAttach";
import DocAttach, { useDocUploads } from "./DocAttach";
import { defaultPrompt } from "../api";
import ReplyBox from "./ReplyBox";
import FilesBar from "./FilesBar";
import PreviewPane from "./PreviewPane";
import TeamPage from "./TeamPage";
import RoutinesPage from "./RoutinesPage";
import SkillsPage from "./SkillsPage";
import AssetsPage from "./AssetsPage";
import GalleryPage from "./GalleryPage";
import BooksPage from "./BooksPage";
import StudioPage from "./StudioPage";
import ToolsPage from "./ToolsPage";
import ProjectsPage from "./ProjectsPage";
import FilesPage from "./FilesPage";
import ProjectSwitcher from "./ProjectSwitcher";
import { useProjects } from "../project";
import ApprovalsBar from "./ApprovalsBar";
import LiveTalk from "./LiveTalk";
import HomePage from "./HomePage";
import InboxPage from "./InboxPage";
import type { SystemInfo } from "./HomePage";
import { Rail, TabBar, VIEWS } from "./Nav";
import type { View } from "./Nav";

interface HiveEntry {
  ts: number;
  agent: string;
  event: string;
  summary: string;
  taskId?: string;
}

interface MemoryItem {
  id: string;
  agent: string;
  text: string;
  importance: number;
  pinned: boolean;
  hits: number;
  project?: string;
  private?: boolean;
}

type RightTab = "commands" | "hive" | "memory" | "telegram";

interface TelegramMsg {
  dir: "in" | "out";
  chatId: string;
  text: string;
  at: number;
}
type CenterTab = "output" | "preview" | "browser";

const STATUS_STYLES: Record<AgentStatus, string> = {
  idle: "bg-slate-700 text-slate-200",
  backlog: "bg-slate-800 text-slate-400",
  queued: "bg-slate-700 text-slate-200",
  routing: "bg-sky-700/80 text-white",
  delegating: "bg-fuchsia-700/80 text-white",
  thinking: "bg-amber-600/80 text-white",
  streaming: "bg-cyan-600/80 text-white",
  executing_tool: "bg-violet-600/80 text-white",
  writing_diff: "bg-violet-600/80 text-white",
  complete: "bg-emerald-600/80 text-white",
  canceled: "bg-slate-600 text-slate-200",
  error: "bg-rose-600/80 text-white",
};

function StatusBadge({ status }: { status: AgentStatus }) {
  return <span className={`px-2 py-0.5 rounded text-[10px] uppercase tracking-wide ${STATUS_STYLES[status]}`}>{status}</span>;
}

export default function MissionControl() {
  const { connection, tasks, statusEvents } = useAgentStream(HARNESS_URL);
  const proj = useProjects();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [images, setImages] = useState<string[]>([]);
  const uploader = useImageUploads(images, setImages);
  const [audio, setAudio] = useState<string[]>([]);
  const audioUp = useAudioUploads(audio, setAudio);
  const [documents, setDocuments] = useState<string[]>([]);
  const docUp = useDocUploads(documents, setDocuments);
  const [targetAgent, setTargetAgent] = useState<RequestedAgent>("auto");
  const [rightTab, setRightTab] = useState<RightTab>("commands");
  const [centerTab, setCenterTab] = useState<CenterTab>("output");
  // Home is the start page (no #); the other pages have their own address
  const [view, setView] = useState<View>(() => (VIEWS.includes(location.hash.slice(1) as View) ? (location.hash.slice(1) as View) : "home"));
  useEffect(() => {
    if (location.hash.slice(1) !== (view === "home" ? "" : view)) history.pushState(null, "", view === "home" ? location.pathname : `#${view}`);
  }, [view]);
  // The phone tab bar's mic: Home does the recording
  const [micSignal, setMicSignal] = useState(0);
  const pressMic = () => {
    if (view !== "home") {
      setView("home");
      setTimeout(() => setMicSignal((n) => n + 1), 80);
    } else setMicSignal((n) => n + 1);
  };
  // Follow the address bar (back/forward, or a pasted #board / #team link)
  useEffect(() => {
    const onHash = () => {
      const h = location.hash.slice(1);
      // #browser opens the Console's Browser tab (an agent asked for you there)
      if (h === "browser") {
        setView("console");
        setCenterTab("browser");
        // Clear it so the same button works next time
        history.replaceState(null, "", location.pathname);
        return;
      }
      setView(VIEWS.includes(h as View) ? (h as View) : "home");
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener("popstate", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
    };
  }, []);
  const [hive, setHive] = useState<HiveEntry[]>([]);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [newMemory, setNewMemory] = useState("");
  const [tgMsgs, setTgMsgs] = useState<TelegramMsg[]>([]);
  const [tgChats, setTgChats] = useState<string[]>([]);
  const [tgConnected, setTgConnected] = useState(false);
  const [tgDraft, setTgDraft] = useState("");
  const [tgChatId, setTgChatId] = useState("");
  const [tgSending, setTgSending] = useState(false);
  const [tgError, setTgError] = useState<string | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [dispatchError, setDispatchError] = useState<string | null>(null);
  const [system, setSystem] = useState<SystemInfo | null>(null);
  // How many things wait on you in the Inbox (questions, plans, results to check, approvals)
  const [inboxCount, setInboxCount] = useState(0);
  useEffect(() => {
    const load = () =>
      fetch(`${HARNESS_URL}/api/inbox`)
        .then((r) => r.json())
        .then((d: { count?: number }) => setInboxCount(d.count ?? 0))
        .catch(() => {});
    load();
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, []);
  const outputRef = useRef<HTMLDivElement>(null);
  const telemetryRef = useRef<HTMLDivElement>(null);

  // Follow the newest task unless the user picked one
  const selected = tasks.find((t) => t.id === selectedId) ?? tasks[0];
  const selectedActive = selected && !TERMINAL.includes(selected.status);

  useEffect(() => {
    const load = () =>
      fetch(`${HARNESS_URL}/api/system`)
        .then((r) => r.json())
        .then(setSystem)
        .catch(() => setSystem(null));
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, []);

  // Hive mind and memory panels refresh while they are open
  const loadHive = () =>
    fetch(`${HARNESS_URL}/api/hive?limit=150${proj.query ? `&${proj.query}` : ""}`)
      .then((r) => r.json())
      .then(setHive)
      .catch(() => {});
  const loadMemories = () =>
    fetch(`${HARNESS_URL}/api/memories${proj.query ? `?${proj.query}` : ""}`)
      .then((r) => r.json())
      .then(setMemories)
      .catch(() => {});
  useEffect(() => {
    if (rightTab === "commands") return;
    if (rightTab === "telegram") return;
    const load = rightTab === "hive" ? loadHive : loadMemories;
    load();
    const timer = setInterval(load, 4000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rightTab, proj.query]);

  useEffect(() => {
    if (rightTab !== "telegram") return;
    const load = () =>
      fetch(`${HARNESS_URL}/api/telegram/messages`)
        .then((r) => r.json())
        .then((d: { connected: boolean; messages: TelegramMsg[]; chats: string[] }) => {
          setTgConnected(d.connected);
          setTgMsgs(d.messages);
          setTgChats(d.chats);
          if (!tgChatId && d.chats[0]) setTgChatId(d.chats[0]);
        })
        .catch(() => {});
    load();
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rightTab]);

  const sendTelegram = async () => {
    if (!tgDraft.trim() || tgSending) return;
    setTgSending(true);
    setTgError(null);
    try {
      const res = await fetch(`${HARNESS_URL}/api/telegram/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ chatId: tgChatId || undefined, text: tgDraft.trim() }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "send failed");
      setTgDraft("");
    } catch (e) {
      setTgError(e instanceof Error ? e.message : String(e));
    } finally {
      setTgSending(false);
    }
  };

  const memoryAction = async (path: string, body?: unknown) => {
    await fetch(`${HARNESS_URL}/api/memories${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: body ? JSON.stringify(body) : undefined,
    });
    void loadMemories();
  };

  useEffect(() => {
    if (autoScroll && outputRef.current) outputRef.current.scrollTop = outputRef.current.scrollHeight;
  }, [selected?.output, autoScroll]);

  useEffect(() => {
    if (telemetryRef.current) telemetryRef.current.scrollTop = telemetryRef.current.scrollHeight;
  }, [statusEvents.length, hive.length, rightTab]);

  const handleRunTask = async () => {
    if (!prompt.trim() && !audio.length && !documents.length) return;
    setDispatchError(null);
    try {
      const res = await fetch(`${HARNESS_URL}/api/agent/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          prompt: prompt.trim() || defaultPrompt(audio.length, documents.length),
          targetAgent,
          source: "ui",
          project: proj.target,
          images,
          audio,
          documents,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : JSON.stringify(body.error));
      setSelectedId(body.taskId);
      setPrompt("");
      setImages([]);
      setAudio([]);
      setDocuments([]);
    } catch (err) {
      setDispatchError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCancel = async () => {
    if (!selected) return;
    await fetch(`${HARNESS_URL}/api/agent/${selected.id}/cancel`, { method: "POST", headers: authHeaders() });
  };

  const gpu = system?.models[0];
  const connectionDot =
    connection === "open" ? "bg-emerald-500 animate-pulse" : connection === "connecting" ? "bg-amber-500" : "bg-rose-500";

  return (
    <div className="flex h-dvh bg-slate-950 text-slate-100 font-sans">
      <Rail view={view} onView={setView} connection={connection} badges={{ inbox: inboxCount }} />
      <TabBar view={view} onView={setView} onMic={pressMic} badges={{ inbox: inboxCount }} />
      {/* Actions waiting for the user's OK float over every page */}
      <div className="fixed top-3 md:top-[84px] left-1/2 -translate-x-1/2 w-[min(1100px,96vw)] z-40 shadow-2xl shadow-black/70 rounded-lg bg-slate-950">
        <ApprovalsBar />
      </div>
      {/* Live talk: a spoken call with Jarvis, from any page */}
      <LiveTalk />
      {view === "home" && (
        <HomePage
          connection={connection}
          tasks={tasks}
          system={system}
          onNavigate={setView}
          onOpenTask={(id) => {
            setSelectedId(id);
            setView("console");
          }}
          micSignal={micSignal}
        />
      )}
      {view !== "home" && (
    <div className="flex-1 min-w-0 grid grid-cols-3 md:grid-cols-[260px_1fr_380px] grid-rows-[auto_1fr] md:grid-rows-[60px_1fr] gap-4 p-3 md:p-4 max-md:pb-20 max-md:overflow-y-auto">
      {/* HEADER TILE */}
      <header className="col-span-3 bg-slate-900 border border-slate-800 rounded-xl px-4 md:px-6 max-md:py-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-3 min-w-0">
          <div className={`h-3 w-3 rounded-full shrink-0 ${connectionDot}`} title={`Harness: ${connection}`} />
          <h1 className="font-semibold text-lg tracking-wide whitespace-nowrap capitalize">{view}</h1>
          <ProjectSwitcher onManage={() => setView("projects")} />
        </div>
        <div className="hidden md:flex items-center gap-3 text-sm font-mono whitespace-nowrap min-w-0">
          <NoticesBar />
          <span className="text-cyan-400 truncate max-w-[22rem]">
            State: {connection !== "open" ? `Harness ${connection}` : selected ? `${selected.agent} [${selected.status}]` : "Online / Ready"}
          </span>
          <PresetPicker model={system?.model} />
          {system?.telegram && <span className="bg-slate-800 px-3 py-1 rounded-md border border-slate-700" title="Telegram bot is polling">✈ Telegram</span>}
          <span
            className={`px-3 py-1 rounded-md border ${
              !system || system.ollama === "down"
                ? "bg-rose-950 border-rose-800 text-rose-300"
                : gpu && gpu.vramPct < 100
                  ? "bg-amber-950 border-amber-800 text-amber-300"
                  : "bg-slate-800 border-slate-700"
            }`}
            title={
              !system
                ? "The dashboard can't reach the harness (http://localhost:3010), so it can't tell how Ollama is. Check: docker compose ps harness"
                : system.ollama === "down"
                  ? `The harness can't reach Ollama: ${system.ollamaError ?? system.url ?? ""}`
                  : "From Ollama /api/ps. Under 100% means part of the model runs on the CPU."
            }
          >
            {!system
              ? "Harness: not answering"
              : system.ollama === "down"
              ? "Ollama: down"
              : gpu
                ? `GPU: ${gpu.vramPct}% of ${gpu.sizeGB} GB`
                : "GPU: idle"}
          </span>
        </div>
      </header>

      {view === "inbox" && <InboxPage />}
      {view === "board" && <Board />}
      {view === "team" && <TeamPage />}
      {view === "routines" && <RoutinesPage />}
      {view === "skills" && <SkillsPage />}
      {view === "tools" && <ToolsPage />}
      {view === "assets" && <AssetsPage />}
      {view === "gallery" && <GalleryPage />}
      {view === "books" && <BooksPage />}
      {view === "studio" && <StudioPage />}
      {view === "projects" && <ProjectsPage />}
      {view === "files" && <FilesPage />}
      {view === "console" && (<>
      {/* LEFT: TASK HISTORY */}
      <aside className="max-md:col-span-3 max-md:max-h-[45vh] bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-col gap-4 min-h-0">
        <div className="flex-1 min-h-0 flex flex-col">
          <h2 className="text-xs uppercase tracking-wider text-slate-500 mb-3 font-semibold">
            Tasks {system && system.queued > 0 && <span className="normal-case text-slate-400">· {system.queued} queued</span>}
          </h2>
          <nav className="space-y-1 text-sm overflow-y-auto">
            {tasks.length === 0 && <p className="text-slate-600 italic text-xs">No tasks yet.</p>}
            {tasks.map((t) => (
              <button
                key={t.id}
                onClick={() => setSelectedId(t.id)}
                className={`w-full text-left px-3 py-2 rounded flex flex-col gap-1 ${
                  t.id === selected?.id ? "bg-slate-800 text-slate-100" : "hover:bg-slate-800/60 text-slate-400"
                }`}
              >
                <span className="truncate font-mono text-xs">{t.title}</span>
                <span className="flex items-center gap-2 text-[10px] text-slate-500">
                  <StatusBadge status={t.status} />
                  {t.source === "voice" && (
                    <span className="px-1.5 py-0.5 rounded bg-fuchsia-700/70 text-white uppercase tracking-wide" title="Spoken to Jarvis">
                      🎙 voice
                    </span>
                  )}
                  {t.source === "telegram" && (
                    <span className="px-1.5 py-0.5 rounded bg-sky-700/70 text-white uppercase tracking-wide" title="Sent from Telegram">
                      ✈ tg
                    </span>
                  )}
                  {new Date(t.createdAt).toLocaleTimeString()}
                </span>
              </button>
            ))}
          </nav>
        </div>
        <div className="bg-slate-950 p-3 rounded-lg border border-slate-800 text-xs text-slate-400">
          <span className="text-emerald-400 font-semibold block mb-1">Sub-Agent Mode:</span>
          <select
            value={targetAgent}
            onChange={(e) => setTargetAgent(e.target.value as RequestedAgent)}
            className="w-full bg-slate-900 border border-slate-700 text-slate-200 rounded p-1 font-mono"
          >
            <option value="auto">auto (route for me)</option>
            <option value="planner">planner (Lead — delegates)</option>
            <option value="security_audit">security_audit (Defensive Scan)</option>
            <option value="vision">vision (Reads pictures)</option>
            <option value="coder">coder (TypeScript / Python)</option>
            <option value="browser">browser (Web Agent)</option>
            <option value="file">file (Vault & Disk)</option>
          </select>
        </div>
      </aside>

      {/* CENTER: OUTPUT */}
      <main className="max-md:col-span-3 max-md:h-[75vh] bg-slate-900 border border-slate-800 rounded-xl flex flex-col overflow-hidden min-h-0">
        <div className="flex items-center justify-between border-b border-slate-800 bg-slate-950/40 px-4 py-2 text-xs">
          <div className="flex gap-1">
            {(
              [
                ["output", "Output Stream"],
                ["preview", "Preview"],
                ["browser", "Browser"],
              ] as [CenterTab, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setCenterTab(key)}
                className={`px-3 py-1 rounded font-medium ${centerTab === key ? "bg-blue-600 text-white" : "text-slate-400 hover:text-slate-200"}`}
              >
                {label}
              </button>
            ))}
          </div>
          {centerTab === "output" && (
            <label className="flex items-center gap-2 text-slate-400 cursor-pointer select-none">
              <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
              Auto-scroll
            </label>
          )}
        </div>
        {centerTab === "output" && (
          <div ref={outputRef} className="flex-1 p-6 overflow-y-auto font-mono text-sm leading-relaxed text-slate-300">
            {selected ? (
              <pre className="whitespace-pre-wrap break-words font-mono">{selected.output}</pre>
            ) : (
              <p className="text-slate-600 italic">// No active run. Dispatch a prompt to begin.</p>
            )}
          </div>
        )}
        {centerTab === "output" && selected && !selectedActive && selected.source !== "eval" && (
          <>
            <div className="px-3 pt-2">
              <FilesBar taskId={selected.id} canMake={selected.status === "complete"} refreshKey={`${selected.status}-${selected.updatedAt}`} />
            </div>
            <ReplyBox taskId={selected.id} agent={selected.agent} compact />
          </>
        )}
        {centerTab === "preview" && <PreviewPane output={selected?.output ?? ""} active={Boolean(selectedActive)} />}
        <BrowserPane
          baseUrl={HARNESS_URL}
          enabled={Boolean(system?.browser)}
          visible={centerTab === "browser"}
          onStart={() => setCenterTab((tab) => (tab === "output" ? "browser" : tab))}
        />
      </main>

      {/* RIGHT: TELEMETRY + DISPATCH */}
      <aside className="max-md:col-span-3 max-md:h-[75vh] bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-col min-h-0">
        <div className="flex gap-1 mb-2 text-xs">
          {(
            [
              ["commands", "Command Stream"],
              ["hive", "Hive Mind"],
              ["memory", `Memory${system?.memories ? ` (${system.memories})` : ""}`],
              ["telegram", `✈ Telegram${tgConnected ? "" : " (off)"}`],
            ] as [RightTab, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setRightTab(key)}
              className={`px-2.5 py-1 rounded-md uppercase tracking-wider font-semibold whitespace-nowrap ${
                rightTab === key ? "bg-cyan-700 text-white" : "text-slate-500 hover:text-slate-300"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div
          ref={telemetryRef}
          className="flex-1 min-h-0 bg-slate-950 border border-slate-800 rounded-lg p-3 font-mono text-xs overflow-y-auto space-y-1 mb-4"
        >
          {rightTab === "commands" && (
            <>
              <div className="text-emerald-400">Jarvis telemetry online. Awaiting dispatch...</div>
              {statusEvents.map((e) => (
                <div key={e.eventId} className="text-slate-400">
                  <span className="text-cyan-500">[{new Date(e.timestamp).toLocaleTimeString()}]</span>{" "}
                  <span className="text-slate-500">{e.taskId.slice(0, 8)}</span> {e.source === "voice" ? "🎙 " : ""}
                  {e.source === "telegram" ? "✈ " : ""}
                  {e.activeSubAgent} → {e.status}
                </div>
              ))}
            </>
          )}
          {rightTab === "hive" &&
            (hive.length ? (
              hive.map((h, i) => (
                <div key={`${h.ts}-${i}`} className="text-slate-400">
                  <span className="text-cyan-500">[{new Date(h.ts).toLocaleTimeString()}]</span>{" "}
                  <span className="text-slate-200">{h.agent}</span> <span className="text-fuchsia-400">{h.event}</span>{" "}
                  <span className="text-slate-500">{h.summary}</span>
                </div>
              ))
            ) : (
              <div className="text-slate-600 italic">No team activity yet.</div>
            ))}
          {rightTab === "telegram" && (
            <div className="space-y-1">
              {!tgConnected && <div className="text-slate-500 italic text-[11px]">Telegram bot is not running. Set TELEGRAM_BOT_TOKEN in tools/.env.</div>}
              {tgConnected && tgMsgs.length === 0 && <div className="text-slate-600 italic">No messages yet.</div>}
              {tgMsgs.map((m, i) => (
                <div key={i} className={`flex flex-col gap-0.5 ${m.dir === "in" ? "items-start" : "items-end"}`}>
                  <div className={`max-w-[90%] rounded-lg px-2.5 py-1.5 text-xs ${m.dir === "in" ? "bg-slate-800 text-slate-200" : "bg-sky-800 text-sky-100"}`}>
                    {m.text}
                  </div>
                  <span className="text-[10px] text-slate-600">{new Date(m.at).toLocaleTimeString()}{tgChats.length > 1 ? ` · ${m.chatId}` : ""}</span>
                </div>
              ))}
            </div>
          )}
          {rightTab === "memory" && (
            <div className="space-y-2">
              <div className="flex gap-1">
                <input
                  value={newMemory}
                  onChange={(e) => setNewMemory(e.target.value)}
                  placeholder="Add a pinned memory..."
                  className="flex-1 bg-slate-900 border border-slate-700 rounded px-2 py-1 text-slate-200"
                />
                <button
                  onClick={() => {
                    if (newMemory.trim()) void memoryAction("", { text: newMemory.trim(), pinned: true, project: proj.target }).then(() => setNewMemory(""));
                  }}
                  className="px-2 bg-cyan-700 rounded text-white"
                >
                  Add
                </button>
                <button onClick={() => void memoryAction("/maintain")} className="px-2 bg-slate-800 rounded text-slate-300" title="Run decay and merge now">
                  Tidy
                </button>
              </div>
              {memories.length === 0 && <div className="text-slate-600 italic">No memories yet. They are saved after tasks finish.</div>}
              {memories.map((m) => (
                <div key={m.id} className="flex gap-2 items-start border-b border-slate-800 pb-1">
                  <div className="flex-1 text-slate-300">
                    {m.pinned ? "📌 " : ""}
                    {m.text}
                    <div className="text-[10px] text-slate-600">
                      {m.agent} · importance {m.importance.toFixed(2)} · used {m.hits}× · {proj.byId(m.project)?.name ?? "General"} ·{" "}
                      {m.private === false ? (
                        <span title="Cloud models and cloud MCP clients (e.g. Claude Code) can see this">☁ shared</span>
                      ) : (
                        <span title="Never sent to a cloud model">🔒 private</span>
                      )}
                    </div>
                  </div>
                  <button
                    onClick={() => void memoryAction(`/${m.id}/${m.private === false ? "private" : "share"}`)}
                    className="text-slate-500 hover:text-slate-200"
                    title={m.private === false ? "Hide from cloud models again" : "Let cloud models and Claude Code see this memory"}
                  >
                    {m.private === false ? "Make private" : "Share"}
                  </button>
                  <button onClick={() => void memoryAction(`/${m.id}/${m.pinned ? "unpin" : "pin"}`)} className="text-slate-500 hover:text-slate-200">
                    {m.pinned ? "Unpin" : "Pin"}
                  </button>
                  <button onClick={() => void memoryAction(`/${m.id}/delete`)} className="text-slate-500 hover:text-rose-400">
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {rightTab === "telegram" && tgConnected && (
          <div className="space-y-1.5 mb-2">
            {tgChats.length > 1 && (
              <select value={tgChatId} onChange={(e) => setTgChatId(e.target.value)} className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200">
                {tgChats.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            )}
            <div className="flex gap-1.5">
              <input
                value={tgDraft}
                onChange={(e) => setTgDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void sendTelegram(); } }}
                placeholder="Message to Telegram…"
                className="flex-1 bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-sky-500"
              />
              <button onClick={() => void sendTelegram()} disabled={tgSending || !tgDraft.trim()} className="px-3 py-1.5 rounded bg-sky-700 hover:bg-sky-600 disabled:opacity-50 text-white text-xs font-medium">
                Send
              </button>
            </div>
            {tgError && <p className="text-rose-400 text-[11px]">{tgError}</p>}
          </div>
        )}
        <div className="space-y-2">
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void handleRunTask();
            }}
            onPaste={(e) => {
              const files = imageFiles(e.clipboardData?.items);
              if (files.length) {
                e.preventDefault();
                void uploader.add(files);
              }
            }}
            placeholder="Dispatch a task (Ctrl+Enter). Paste pictures here too."
            className="w-full h-24 bg-slate-950 border border-slate-800 rounded-lg p-3 text-sm text-slate-200 resize-none focus:outline-none focus:border-cyan-500 font-mono"
          />
          <ImageAttach value={images} onChange={setImages} uploader={uploader} compact />
          <AudioAttach value={audio} onChange={setAudio} uploader={audioUp} compact />
          <DocAttach value={documents} onChange={setDocuments} uploader={docUp} compact />
          {dispatchError && <p className="text-rose-400 text-xs font-mono">{dispatchError}</p>}
          <div className="flex gap-2">
            <button
              onClick={() => void handleRunTask()}
              disabled={(!prompt.trim() && !audio.length && !documents.length) || connection !== "open" || uploader.busy || audioUp.busy || docUp.busy}
              className="flex-1 bg-cyan-600 hover:bg-cyan-500 disabled:bg-slate-700 disabled:text-slate-400 text-white font-medium py-2 rounded-lg transition-colors text-sm shadow-lg shadow-cyan-950/50"
            >
              Dispatch to Agent
            </button>
            <button
              onClick={() => void handleCancel()}
              disabled={!selectedActive}
              className="px-4 bg-rose-700 hover:bg-rose-600 disabled:bg-slate-800 disabled:text-slate-500 text-white font-medium py-2 rounded-lg transition-colors text-sm"
            >
              Cancel
            </button>
          </div>
        </div>
      </aside>
      </>)}
    </div>
      )}
    </div>
  );
}
