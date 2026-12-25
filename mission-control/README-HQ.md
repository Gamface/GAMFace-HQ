# Mission Control — HQ upgrade

These changes add the features from Mark Kashef's Claude Code "command center" to
your existing Mission Control. Your UI, the `/api/agent/*` routes, the legacy
`/command` and `/stream` routes used by voice Jarvis, and the eval suite all keep working.

## What's new

| Feature | Where | Notes |
|---|---|---|
| **Delegation** | `src/hq/team.ts`, `src/ui.ts` | Jarvis (planner) can hand parts of a job to coder, browser, file and security_audit by writing `@coder: …` lines. Each teammate's output streams into the same task under its own header, then Jarvis writes the combined final answer. |
| **Auto-routing** | `routeTask` in `team.ts` | New `auto` choice (now the dashboard default). A quick call to `OLLAMA_FAST_MODEL` picks the agent; keyword fallback if Ollama is down. |
| **Hive mind** | `src/hq/hive.ts` | Shared activity log (routing, handoffs, results) injected into every agent's prompt. Saved to `data/hive.json`. **Hive Mind** tab on the dashboard. |
| **Memory** | `src/hq/memory.ts` | Facts are extracted between tasks (never while one is running), recalled by relevance, and every 30 min unpinned memories decay, faded ones are forgotten and duplicates merge. **Memory** tab: add, pin, delete, tidy. Saved to `data/memories.json`. |
| **Obsidian** | `vaultNotes` / `saveNotes` | Agents read `HQ/shared.md` and `HQ/agents/<agent>.md` from your vault. The file agent can save notes to `HQ/inbox/`. |
| **Exfiltration guard** | `src/hq/guard.ts` | API keys, tokens, private keys and `password=` values are redacted from the live stream (even when split across token batches), the hive log, memories, notes and Telegram. |
| **Decision Inbox** | `src/hq/inbox.ts`, `ui/src/components/InboxPage.tsx` | One page for everything waiting on you: agents leave questions instead of stopping to wait, plans wait for your markup, and finished work is listed. Answers go back to their card as a reply. See *Decision Inbox and Plan Markup*. |
| **Plan Markup** | `src/hq/plans.ts`, `ui/src/components/PlanReview.tsx` | *Plan first* cards write a plan and stop. Comment on, cut or replace parts of it, then send it back for another version or approve it and the card does the work. |
| **Telegram** | `src/hq/telegram.ts` | Long-polling bot with a chat ID allowlist. `/coder …` picks an agent, `/status` shows the queue. Answers come back when the task finishes. Inbox questions arrive with a button per option; tap one or reply to answer (`/questions`, `/answer <code> …`). |

| **Code preview** | `ui/src/components/PreviewPane.tsx` | **Preview** tab renders the HTML, CSS and JavaScript from the selected task in a sandboxed frame (no access to Mission Control). Reload, open in a new tab, copy the HTML, or show the code blocks. Other languages are listed but not run. |
| **Visible browser** | `src/hq/browser.ts`, `src/hq/browser-agent.ts`, `ui/src/components/BrowserPane.tsx` | The browser agent now drives a real headless Chrome (its own container) step by step: open, click, type, scroll, back, then answer with its sources. The **Browser** tab shows the live screen, the address bar and every action, and opens by itself when browsing starts. Works for direct tasks and when Jarvis delegates to the browser. |
| **Prompt caching** | `teamContext` / `withLiveContext` | The system prompt holds only text that stays the same between calls (persona, team, rules, vault notes), so Ollama reuses its cached work for it. The hive log and memories, which change every call, travel with the request instead. |
| **No silent thinking** | `makeJsonChat` in `src/hq/ollama.ts` | Routing and memory calls send `think: false` to models that support it, so qwen3 answers right away instead of reasoning first. |
| **Preflight** | `scripts/preflight.ts` | `npm run preflight` checks the whole chain and prints a latency budget (see below). |

## Board, per-agent models and saved history (Phases 0–2)

**Saved history (Phase 0).** Tasks, their output and settings live in `data/mission-control.db`
(Node's built-in SQLite, no packages). A restart loses nothing: queued cards carry on, and a
run that was cut off mid-way comes back in **Failed** marked *interrupted*, waiting for you to
press **Retry**. It isn't re-run on its own.

**A different model for each agent (Phase 1).** On the **Team** page each agent (Jarvis,
Coder, Browser, File, Security, plus the Router and Memory helpers) gets:
- a model from any provider: `ollama/…` (local GPU), `lmstudio/…`, or a cloud provider once its
  key is in `.env` (`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`),
  or any OpenAI-compatible server you add (vLLM, Groq, a second Ollama…);
- a **fallback** used if the model fails before answering, or once a cloud model passes its
  **daily token cap**;
- context size, temperature and thinking on/off;
- today's token use.

Keys are only ever read from `.env`; the database and dashboard never see them. Delegated
handoffs use each teammate's own model (the output header says which). Say or type
`switch to claude`, `switch coder to local`, `use openrouter/x for the browser` or `go local`
in the dashboard, Telegram or voice; nicknames like `claude` are set on the Team page.
Your one GPU can only hold so much, so the queue prefers a card that uses the model already
loaded (for at most `MODEL_GROUP_MAX_WAIT_MS`, default 60 s). Setting
`OLLAMA_MAX_LOADED_MODELS=2` for Ollama on Windows keeps the main and helper models loaded together.

**Local models with colibri.** [colibri](https://github.com/JustVugg/colibri) runs large
mixture-of-experts models on your own PC, keeping rarely used experts on disk. Set
`COLIBRI_BASE_URL` in `.env` (from the container: `http://host.docker.internal:<port>/v1`) and
`colibri/…` models appear on the Team page as a **local** provider, so the local-only lock and
the private-context rule treat them like Ollama. `COLIBRI_MODEL` and `COLIBRI_BIG_MODEL` add the
nicknames `colibri` and `colibri-big` (`switch Jarvis to colibri`).
**Jarvis compares models himself.** Ask him: *"compare qwen3:14b, gemma3:27b and qwen3:30b,
pull the ones I don't have"*. His `models.compare` tool (it asks first: it downloads 15–20 GB a
model and uses the graphics card for a few minutes) gives each model the same checks on this
PC's Ollama: tokens a second, first-answer time, how much fits on the graphics card, routing
JSON and tool-call JSON (what the router and tools agent need), plus a writing sample. He ends
with a recommendation; switching stays your call (Models page, or "switch the planner to …").
Run it while HQ and ComfyUI are idle. `scripts/bench-models.sh` runs the same checks from WSL.

**Bonsai 27B.** Prism ML's Ternary-Bonsai-2-27B (about 6 GB, runs on a CPU) served by
openset-llm on the S8 (tested there: a 1,300-word chapter in about 6 minutes, tool choice 5/5,
strict JSON 3/3, 7 GB of RAM; about 4x faster than plain llama.cpp). Set `BONSAI_BASE_URL`
(S8: `http://192.168.4.101:8093/v1`, once it listens on the home network with a firewall rule
that admits only GAMFace16; this PC: `http://host.docker.internal:<port>/v1`) and `BONSAI_MODEL`
(default `openset-llm`, the API's model id) in `.env`: `bonsai/…` appears on the Team page as a
**local** provider, with the nickname `bonsai` ("switch the writer to bonsai"). Use it for
writing (book drafts, summaries) where a bigger brain helps and speed doesn't; it's weaker at
choosing tools and strict JSON, so keep Tools, the router and the planner on Ollama, and give
its agent a **Time limit** on the Team page if answers are slow.
- Link the models you already have in Ollama with colibri's model linker instead of
  downloading them again.
- A mid-size model held in RAM/VRAM answers at interactive speed. A very large one streamed
  from disk manages about 1–1.5 words a second on a fast internal NVMe drive (far less on SATA
  or USB), so give that agent a **Time limit** on the Team page (minutes; it overrides
  `TASK_TIMEOUT_MS` for that agent's cards, and Jarvis gets the longest limit of his team).
- Router and Memory stay on the small Ollama model, so background calls never push the big
  model's cached prompt out.

**Kanban board (Phase 2).** The **Board** view has Backlog → Ready → Running → Review → Done / Failed.
- **+ New card**: task, agent (or auto-route), priority, cards it waits for, and whether you
  want to review the result. Park it in Backlog or queue it in Ready.
- **Drag** Backlog ⇄ Ready to queue or park, Review → Done to accept, Failed/Done → Ready to
  run again. Drop a card on another card to reorder. Ready runs by priority, then board order.
- **Dependencies**: a card waits until the cards it depends on are done (and accepted, if they
  need review). Dependency loops are refused.
- **Card panel** (click a card): status, agent and model, each handoff with its own model and
  answer, the full output, the code preview, and the actions that fit (Queue, Edit, Accept,
  Retry, Cancel, Remove).
- Tasks from the console, Telegram, voice and the API all appear on the board too.

Board API: `GET /api/board`, `POST /api/tasks` (`title`, `prompt`, `targetAgent`, `priority`,
`dependsOn`, `needsReview`, `column`), `PATCH /api/tasks/:id`, `POST /api/tasks/:id/retry|accept|archive`.
Models API: `GET /api/models`, `PUT /api/models`, `GET /api/models/available?provider=…`, `GET /api/models/check`.

## Brain: shared memory with Claude Code

Memory lives in the `brain-db` Postgres container, shared with outside agents over MCP
at `http://localhost:3010/mcp`. On first start your old `data/memories.json` is imported
once, and the vault's `HQ/` notes are copied into canon docs (kept in sync every few
minutes). Set `BRAIN_DB_PASSWORD` in `.env` and `ollama pull nomic-embed-text` first.
Connect Claude Code with `docker compose exec harness npm run brain:token -- claude-code`.
Cloud clients only see memories and notes you've shared: **Share** in the Memory panel,
or `cloud: true` in a note's frontmatter (on Home too). Projects carry over: a memory
learned in a project is only recalled there (and General ones everywhere), and a project
kept on this PC keeps all its memories private. Move one with
`POST /api/memories/:id/move {"project": "<id>" | null}`. Details: [brain/README.md](brain/README.md).

**Nightly backup:** the `brain-backup` service dumps the whole brain (memories, canon docs,
graph, trackers) every night at 03:17 to `<vault>/Backups/brain/brain-<date>.sql.gz` and keeps
the newest 14, so it travels with the vault (NAS, GitHub backup). Change it with
`BRAIN_BACKUP_DIR`, `BRAIN_BACKUP_AT` and `BRAIN_BACKUP_KEEP` in `.env`; make one now with
`docker compose exec brain-backup bash /backup.sh now`; restore steps are at the top of
`brain/backup.sh`. The dumps hold your private memories in plain text: keep any repository
they reach private.

## Privacy, spend caps and read-only runs

Every model request, including routing, memory, browser steps, delegation,
synthesis and every fallback, goes through one gateway (`src/hq/gateway.ts`).
On each request it applies, in order:

1. **Local-only lock.** Agents marked *Local only* (File and Memory by default) never
   reach a cloud provider. The Team page and `switch file to claude` refuse it, and the
   gateway refuses it again at send time, so no code path can get around it.
2. **Spend caps.** Set a price per cloud model ($ per million input and output tokens),
   a monthly cap per agent, and an overall monthly cap. The gateway checks before each
   request, counting what's already spent this month plus an estimate of this request's
   input cost, and records the real cost of input and output tokens afterwards.
   **At the cap, the agent uses its local model instead**, the card's output says so, and
   a notice appears in the dashboard header. A capped agent whose cloud model has no
   price set also goes local, rather than spending without a limit. Until you save an
   overall cap on the Team page, a default of $20 a month applies (`MONTHLY_BUDGET_USD`
   in `.env`; `none` for no default). Clearing the field on the Team page means no cap.
   A daily token cap with no fallback model sends the agent to the default local model.
   **Private handoffs:** when a lead's turn included private material, the teammates it
   delegates to stay on a local model too, unless *Private → cloud* is ticked for them.
3. **Private-context rule.** Vault notes, memories and the hive log are marked private
   where they enter a prompt. Local models get them in full; cloud models get a stand-in:
   the hive as bare activity (who did what, no details), no memories and no vault notes,
   unless you tick *Private → cloud* for that agent. Anything an agent wrote **after**
   seeing private material is private too: if a local teammate answered from your notes,
   that answer is withheld when a cloud lead combines the results, and memory extraction
   never shows a cloud model an answer written from private material. Cards that used
   private context show 🔒.

**Read-only runs** (tick *Read-only run* on a card; routines will use this until the
approval rules in Phase 4 exist):
- the browser gets a **fresh profile** for the run, so it is never logged in anywhere;
- pages may only be opened on the card's **allowed sites** (or the sites named in the task),
  plus web search; links to other sites are refused, so a one-click unsubscribe, logout or
  "confirm" link elsewhere can't fire; a search result is opened only if it leads to an
  allowed site, and a run with no sites named can read search results but open none;
- **no typing, no buttons**: clicks only follow links;
- the browser blocks **every request that isn't a plain page load** (no form submits, no
  data sent by page scripts);
- no notes are written to the vault and no memories are saved.

**Routine runs** (cards with source `routine`) are always read-only: the server forces it
when the card is created, refuses edits that would switch it off, and checks again when it
runs. Each has one destination (`deliverTo`: `dashboard`, `telegram` or `obsidian`, a note
in `HQ/routines`); its prompt can't switch models, and its findings stay on its card rather
than in the hive log. Rules: `src/hq/routine.ts`.

## Videos with Remotion

Ask for a video ("make a 20-second intro video for my channel", "create an animated logo",
"use Remotion to…") and the **Coder** writes a Remotion scene: one React/TypeScript file.
Mission Control sends it to the **video service**, which renders it with real Remotion
into an MP4 that appears on the card (🎬): play it there or download it.
- If Remotion can't render the scene, the error goes back to the Coder to fix, up to twice
  (`VIDEO_FIX_ROUNDS`). Reply to the card ("make the title bigger") and it renders again;
  **🎬 Render again** on the card re-renders without asking the model.
- Limits: at most 1920×1080 (portrait is fine), 60 fps and `VIDEO_MAX_SECONDS` (60).
  Scenes can use `remotion`, `@remotion/transitions`, `@remotion/shapes`,
  `@remotion/paths`, `@remotion/noise`, `@remotion/three`, `three` and
  `@react-three/fiber`. Pictures attached to the card are passed in as `props.images`.
- The video service (`video/`, the `video` container) is built once with internet: it
  downloads Remotion 4.0.487 and its Chrome, about 1 GB, so the first
  `docker compose up -d --build` takes a while. At runtime it's on a private network with
  no internet, sees none of your files or keys, runs as an ordinary user, and only the
  harness can reach it. The scene code runs only inside it. No internet means scenes use
  system fonts and draw their own graphics (no web fonts or remote images).
- There's no GPU in the container, so Remotion renders in software (`VIDEO_GL=swangle`,
  which also runs 3D). Expect roughly a few seconds of rendering per second of video for
  simple scenes; `VIDEO_CONCURRENCY` sets how many Chrome tabs render frames at once.
- Licence: Remotion is free for individuals and companies of up to 3 people; larger
  companies need a company licence (remotion.pro).
- The card's time limit is paused while rendering.

API: `POST /api/tasks/:id/video` renders the scene in a finished card's answer. The video
service itself: `POST /render`, `GET /jobs/:id`, `GET /jobs/:id/video`, `GET /health`.

## Studio: songs, stems, practice, karaoke and sheet music

The **Studio** page (music-note icon) is the music half of Jarvis Studio (from ods-Jarvis),
rebuilt for this PC so the heavy work runs on the **RX 9060 XT**. Docker can't use an AMD card
on Windows, so the GPU work goes through **ComfyUI** on Windows (already set up for pictures),
and everything else runs in the new **`studio` container**.

| What | Where it runs |
|---|---|
| **Add vocals**: lyrics sung over your instrumental, in its tempo and key (found automatically). ACE-Step re-performs your original upload with the lyrics sung on it, and that whole take is the song (voice and music made together, so nothing is split and the voice stays clean). **Keep my instrumental exactly** instead splits the vocals out and lays them over your untouched original (rougher voice, can drift off the beat). **✍ Write lyrics for me** writes them from a theme | Graphics card (ComfyUI); lyrics by the lead's model |
| **New songs**: ACE-Step 1.5, sung (with your lyrics, marked `[verse]`, `[chorus]`, `[bridge]`) or instrumental, 10 s to 10 min, with BPM, key, time signature and language | Graphics card (ComfyUI) |
| **Stems**: vocals, drums, bass and other (Hybrid Demucs) | Graphics card with the stems node below; otherwise the CPU (same model, slower) |
| **Stems mixer**: play every part in sync in the browser, mute, solo, levels | Your browser |
| **Practice tracks**: leave parts out, 50–150% speed (same key), ±12 semitones (same speed), a section | CPU (ffmpeg + rubberband) |
| **Karaoke**: backing without vocals (or with a quiet guide), key change, timed lyrics as `.lrc` | CPU; lyrics by Whisper in the voice service |
| **Sheet music**: vocals, bass and other parts as MIDI, PDF and MusicXML | CPU (basic-pitch's ONNX model + MuseScore 3) |
| **DAW export**: one ZIP with every stem lined up at 0:00, a REAPER project and steps for Audacity and Ardour | CPU |

Add audio with **+ Add audio** (MP3, WAV, FLAC, M4A, OGG, or a video's sound; up to 100 MB and
20 minutes). It isn't split into stems until you press **Split into stems** (the mixer, practice tracks, karaoke, sheet music and DAW exports need stems; adding vocals doesn't). Only use audio you have the right to use.
Everything lands in `mission-control/data/studio` (`library/` for songs and stems, `outputs/`
for finished work), and each job's files play or download from the page.

### Jarvis and your Music folder

Jarvis can work the studio for you: *"add lyrics to C:\Users\you\Music\My Beat.mp3 about
loyalty, male rapper"* finds the file in your Music folder, adds it, writes the lyrics and sings
them over the beat. He can also write lyrics on their own, make a new song, and tell you how
studio jobs are going. These are **studio tools** (`studio.find_music`, `import_song`,
`write_lyrics`, `add_vocals`, `make_song`, `list_songs`, `job_status`) that run inside the
harness; adding a song and starting a job ask you first, like other tools that change things.

To let him (and the Studio page's **Find in Music folder** box) see your music, share the folder
read-only: in `mission-control/.env` set

```
MUSIC_DIR=/mnt/c/Users/<you>/Music
```

(that's the WSL form, for `docker compose` run in WSL; use `C:\Users\<you>\Music` if you run it
in PowerShell) and run `docker compose up -d studio harness`. The **Music folder** chip turns
green. Paths can be typed either way (`C:\Users\...` or `/mnt/c/...`); nothing outside the folder
can be read.

### Setting it up on the PC

1. **Build and start it:** `docker compose up -d --build studio` (the first build downloads
   about 2 GB: CPU PyTorch, ffmpeg, MuseScore and the Demucs weights).
2. **ACE-Step 1.5 in ComfyUI:** open ComfyUI in your browser (http://127.0.0.1:8188, the
   background copy Mission Control uses; don't press Start in the Desktop app while it runs),
   pick *Templates → Audio → ACE-Step 1.5* and download its models. Either version works: the
   all-in-one `ace_step_1.5_turbo_aio.safetensors`, or the split files (`acestep_v1.5_turbo`,
   `qwen_0.6b_ace15`, `qwen_1.7b_ace15`, `ace_1.5_vae`, about 9 GB). The Studio page shows
   **ACE-Step songs** in green once ComfyUI has them.
3. **Stems on the graphics card:** copy `tools/comfyui/custom_nodes/mission_control_stems` into
   ComfyUI's `custom_nodes` folder
   (`%LOCALAPPDATA%\Comfy-Desktop\ComfyUI-Installs\GAMFace\ComfyUI\custom_nodes`) and restart
   ComfyUI. It downloads the Demucs weights (about 320 MB) the first time. Until then stems are
   split on the CPU, with the same result.
4. **Speed:** ComfyUI's AMD bug workaround (hipBLASLt off, see *Pictures*) slows everything on
   the card, songs included. After updating Comfy Desktop, try without those two settings.

### How it fits together

- The studio container is on the private `render` network with the harness and the voice
  service, plus its own `studio-out` network so it can reach ComfyUI at
  `host.docker.internal:8188` (`COMFY_URL`). It isn't published to your machine. The
  dashboard reaches it through the harness at `/api/studio/*`, where changes need the token
  like the rest of the API.
- **One job at a time:** splitting and songs use the graphics card or every CPU core, so jobs
  queue. Jobs cut off by a restart are marked interrupted, and you can run them again. A new
  song is split straight after it's written (untick that if you don't need stems).
- **Live control of desktop apps** (Guitarix, Ardour, Audacity, OBS) from Jarvis Studio on
  gamface-S8 isn't part of this: the studio gives you files to open in them. Guitarix has no
  Windows version.
- Tests: `docker compose run --rm studio python -m unittest discover -s tests` (real ffmpeg,
  rubberband, basic-pitch, MuseScore and Inkscape; an untrained Demucs and a fake ComfyUI).

### Pictures

The Studio's **🖼 Pictures** mode, and the same tools for Jarvis (`studio.picture_text`,
`svg_design`, `upscale_picture`, `edit_picture`, `composite_pictures`, `convert_picture`,
`preview_picture`, `add_picture`, `find_pictures`, `list_pictures`). Every tool makes a new
file in `data/studio/outputs/pictures`; originals are never changed.

| Tool | What it does | Runs on |
|---|---|---|
| **Finish** | Auto contrast, brightness, contrast, colour, warmth, sharpen, vignette, film grain; whole picture or the first box drawn | CPU |
| **Text on it** | Real, sharp titles and credits on artwork (Inkscape, Inter), 7 positions, any colour | CPU |
| **Upscale 4×** | Real-ESRGAN, e.g. so a cover reaches 300 dpi | Graphics card (ComfyUI) |
| **Repaint part** | Drag boxes on the picture (Shift+drag for parts to keep) and describe what goes there; only the boxes change | Graphics card (ComfyUI, Z-Image) |
| **SVG design** | Title cards, posters, cover layouts as PNG or PDF; self-contained SVG only (no links to files or the web) | CPU (Inkscape) |
| **Convert** | PNG, JPG, WebP, TIFF, PDF (and PSD, TIFF, SVG, PDF in) | CPU |
| **Composite** (Jarvis) | Paste part of one picture into another, colour-matched, feathered, optionally keyed | CPU |
| **Preview** (Jarvis) | A pixel grid with the edit boxes on it, or a contact sheet, shown on the card | CPU |

- **Upscale model:** download
  [RealESRGAN_x4plus.pth](https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth)
  (64 MB) into `%LOCALAPPDATA%\Comfy-Desktop\ComfyUI-Shared\models\upscale_models` and restart
  ComfyUI; the **Upscale 4×** chip turns green. Repainting uses the Z-Image files you already have.
- **Pictures and Downloads folders:** like `MUSIC_DIR`, set `PICTURES_DIR` and `DOWNLOADS_DIR` in
  `mission-control/.env` (read-only) to add pictures by path or with **Find**.
- **Trash:** the 🗑 buttons (outputs and pictures) move files to `data/studio/.trash/<time>/`,
  where you can put them back or delete them for good.
- Jarvis can work on a picture the picture tool just made on his card: name it by its file name.

### Video studio

**▶ Video studio** on the Studio page runs Jarvis Studio's video workflows (its code, from
ods-Jarvis commit afca719, is in `studio/mcstudio/js/video`, with changes marked `HQ:`).
Songs come from the music library; upload clips, photos and recordings into **media folders**
(up to 200 MB each, kept in `data/studio/media`). Finished videos play on the page and land in
`data/studio/outputs`.

**Clips from other apps** (InstaDoodle whiteboard videos, ToonBee cartoons, phone videos):
export them to Downloads (`DOWNLOADS_DIR` in `.env`). Then either use **Add from your PC folders**
under Your media (newest first; Add or Add all into the media folder), or ask Jarvis: "make a
beat-cut video to All Blacks from the cartoons I exported today". His tools are
`studio.find_clips` (with `recent_hours`), `studio.add_clips` (into a media folder) and
`studio.make_video` (beat_edit, themed_video, narrated, captions, shorts); adding and making ask
first. He can't drive InstaDoodle or ToonBee themselves: neither has an API.

| Workflow | What you get |
|---|---|
| **Themed music video** | Real photos and video clips that fit the song's theme ("open road, sunset over the sea", or the song's own style when left empty), cut to the beat with lyrics and a title. Footage comes from **free stock** (Pexels and Pixabay: get free keys at pexels.com/api and pixabay.com/api/docs and put them in `PEXELS_API_KEY` / `PIXABAY_API_KEY` in `.env`), **photo-real AI pictures** from ComfyUI on the graphics card, and/or **your media folder**, in any mix. Every stock shot's photographer and page goes in `credits.txt`; the footage is kept as a media folder (`themed-<title>`) so you can reuse or trim it |
| **Visualizer** (music video) | A moving waveform lane per part, spectrum bars or one big waveform; title card, lyrics, thumbnail; 16:9, 9:16 or 1:1; a section by start and end |
| **Shorts** | 9:16, 1:1 and 16:9 clips of a song (its loudest part) or of your video, with captions and -14 LUFS audio. Never posts anywhere |
| **Beat-cut edit** | A media folder cut every 2, 4 or 8 beats of a song, plus an `.otio` timeline for Kdenlive |
| **Narrated video** | Kokoro reads your script, one slide or photo per paragraph, captions from the script, music ducked under the voice |
| **Explainer** | Any length, scene by scene: a picture per scene from ComfyUI on the graphics card (Z-Image Turbo), 12 looks (cinematic, documentary, 3D cartoon, anime, watercolor storybook, comic, claymation, pencil sketch, flat, retro VHS, whiteboard, social), chapter cards, animated captions, `chapters.txt` for YouTube. Each scene's pieces are kept, so a changed scene is the only one made again. **Characters** (optional) stay the same in every scene, see below |
| **Captions** | Whisper subtitles (`.srt`) for any video, optionally burned in |
| **Performance** | Your take (recorded in OBS or on a phone) lined up with the studio backing by cross-correlation, mixed, with lyrics |

**Characters in an explainer.** Add up to 8 on the form: a name and a look (or your own picture on
a plain or see-through background, from a media folder). Each is drawn once, cut out, and that
same picture is placed in every scene they're in, so they look identical throughout. They keep
one pose: no walking, no lip-sync. Say who is in a paragraph and where on a line that isn't spoken:

```
[Marcus, Damien | a dim neighbourhood bar at night]
Then a stranger placed twenty dollars beside his empty glass.
```

Up to 3 per scene, left to right. `[none | the place]` shows nobody. Without a line, the characters
the paragraph names are shown and the place stays the same. A drawing that can't be cut out is
drawn again twice; a different **drawing number** gives another version of the same look. The
cut-outs are saved in the project's `characters/` folder. In chat, "make a cartoon video about…"
goes to the Tools agent (`studio.make_character_video`, asks first) instead of Remotion. The code
is ods-Jarvis's (commit 921d0f1); reading the script for who is where is HQ's.

What changed from gamface-S8:

| On the laptop | In HQ |
|---|---|
| StemDeck songs and lyrics | The studio library; lyrics are what Whisper hears in the vocals (kept with the song) |
| Lemonade SD-Turbo pictures (CPU, 512 px) | ComfyUI Z-Image Turbo on the RX 9060 XT (about 1 megapixel) |
| MOSS-TTS voice cloning, Kokoro | Kokoro in the voice service (no voice cloning) |
| Lemonade's Whisper | Whisper in the voice service |
| Intel VAAPI encoding | x264 on the CPU (the container has no GPU) |
| Live OBS recording (perform start/finish) | Record in OBS yourself, upload the take, use **Performance** |
| Song sections (chorus) from StemDeck | Not detected: give start and end, or shorts use the loudest part |

Videos render on the CPU: expect a few minutes per minute of video, longer for explainers
with a picture per scene (each picture is a ComfyUI job on the graphics card).

API: `GET /api/studio/media`, `POST /api/studio/media {folder, filename, data}` (base64), and
`POST /api/studio/jobs` with `type` one of `music_video`, `shorts`, `beat_edit`, `narrated`,
`explainer`, `captions` or `performance` (media by its path, e.g. `media/my-clips`).

API (through the harness): `GET /api/studio/health|songs|jobs|outputs`, `GET /api/studio/songs/:id`,
`POST /api/studio/songs {title, filename, data}` (base64), `DELETE /api/studio/songs/:id`,
`POST /api/studio/jobs {type: split|song|vocals|practice|karaoke|sheet|daw|upscale|edit, …}`,
`GET /api/studio/pictures`, `POST /api/studio/pictures` (base64) and `/pictures/{import,text,svg,preview,composite,convert}`,
`DELETE /api/studio/outputs/<path>` (to the trash),
`POST /api/studio/jobs/:id/cancel`, `GET /api/studio/files/<path>` (`?download=1`).

## Automations

HQ does these by itself. Each can be turned off in `.env`.

| Automation | What happens | Setting |
|---|---|---|
| **ComfyUI on demand** | A studio job that needs ComfyUI (songs, vocals, upscale, repaint, AI pictures) while it's down asks the PC to start it and waits up to 2½ minutes, instead of failing. Needs a one-time `sudo bash scripts/setup-comfy-autostart.sh` in WSL (a small service that runs the *Mission Control ComfyUI* scheduled task when asked). | `COMFY_START_WAIT` |
| **Auto-retry** | A studio job that failed only because ComfyUI wasn't running runs again by itself when ComfyUI is back (once, within a day). | always on |
| **Health watch** | ComfyUI, Ollama and the voice service are checked every 3 minutes; a notice when one goes down or comes back (also on Telegram with `HQ_TELEGRAM_ALERTS=on`; off by default because Telegram belongs to Jarvis Studio on the S8). | always on |
| **Watch folders** | New videos saved in Downloads (InstaDoodle, ToonBee, phone exports) go into the studio's media folder `from-downloads`. Audio you drop in `Music\HQ Inbox` is added to the studio library (not split). Only files saved after the watcher started count; you get a notice. | `WATCH_CLIPS`, `WATCH_MUSIC_FOLDER` |
| **Song → video** | Tick **Then make videos** on Add vocals (or ask Jarvis): when the song is done it's split and a music video (16:9, lyrics) and Shorts (9:16 and square, captions) are made. | per song |
| **Book autopilot** | Tick **Autopilot** on New book (or on a book's page): the outline is approved by itself, and a finished book gets its listing kit and ebook cover; you're told it's ready for KDP. | per book |
| **Vault inbox** | Any vault note tagged `#hq/task` (in the text or front matter tags) becomes a card; an edited note makes a new card. With `VAULT_PLAY_IDEAS=on` (off by default: plays belong to Jarvis Studio on the S8), a note in `Plays/Ideas/` becomes a new play. Notes are only read. | `VAULT_INBOX`, `VAULT_PLAY_IDEAS` |
| **Codex nightly** | Lines like `- [ ] my-project: fix the failing tests` in the vault note `HQ/Codex queue.md` run as Codex jobs at night, one after another, each once; a notice and Telegram message list the results. Tick the lines yourself when you're happy. | `CODEX_NIGHTLY=02:30` (off when empty) |
| **Suggested routines** | On the Routines page: **Morning brief**, **Book niche scout**, **Weekly vault review** and **Weekly content pack**, one click each (to the dashboard; change it per routine). Routines are read-only: they report and write, and never change anything. | per routine |

Nothing here posts or publishes anything, and anything that deletes or overwrites still asks you.
**Who does what:** GAMFace16 (HQ) is the GPU and render worker (songs, vocals, stems, upscales,
videos, local models); Jarvis Studio on the S8 owns books, plays, Drive and Telegram. That's why
`VAULT_BOOKS`, `VAULT_PLAY_IDEAS` and `HQ_TELEGRAM_ALERTS` are off unless you turn them on.
`GET /api/automations` shows the health watch, vault inbox and Codex nightly status.

## Live talk: talk with Jarvis out loud

The **🎙 Live** button (bottom right, on every page) starts a spoken call with Jarvis. It all
runs on this PC: the voice service's Whisper hears you and Kokoro speaks (the voice is the
brand voice from Assets). Ideas from The AI Automators' HAL 9001 guide, on HQ's own stack.

- **Just talk.** The page listens all the time with the browser's echo cancellation, notices
  when you start and stop talking, and sends each thing you say to Whisper.
- **Quick replies.** Jarvis answers in a sentence or two and starts speaking after the first
  sentence is written, so the first words usually come in 1–3 seconds. Nothing is read out as
  markdown, lists or links.
- **Interrupt him.** Talk over Jarvis and he stops and listens.
- **Tools out loud.** Studio, books, pictures, clips and Codex work through his tools. Anything
  that changes something is asked first: "Shall I studio add vocals for All Blacks? Yes or
  no?" Say yes or no. Silence for a minute counts as no.
- **Bigger jobs on the board.** Research, browsing, coding and file work become cards (source
  *voice*); Jarvis says "That's on the board" and, when the card finishes, its headline.
- **"Still on it."** when a turn has been quiet for 5 seconds.
- **Hang-up.** The call hangs up after 2 minutes of quiet, or with **Hang up**. **Mute** stops
  listening without hanging up. **Hide** keeps the call going while you use HQ.

Notes: the microphone works on `http://localhost` (this PC) or an `https` address only, so on
your phone it needs an https link. Live talk uses the planner's model (Models page), and waits
its turn on the graphics card if a card is using the same local model. Use headphones if Jarvis
keeps hearing himself. API: `POST /api/live/hear`, `POST /api/live/turn` (JSON lines),
`POST /api/live/cancel`, `GET /api/live/news`, `POST /api/live/hangup`, `GET /api/live/status`.

## Codex: coding jobs on your ChatGPT subscription

The **`codex` container** runs OpenAI's Codex CLI, signed in with your ChatGPT account, so
coding jobs use your ChatGPT plan's Codex allowance instead of API credits. It works only in
the project folders in **`~/code`** (`CODE_DIR`); nothing else of yours is mounted in it.

1. `mkdir -p ~/code` and put (or `git clone`) your projects there, one folder each.
2. `docker compose up -d --build codex`
3. Sign in once: `docker compose exec -it codex codex login --device-auth`. It prints a code
   and a link; open the link, sign in to ChatGPT and enter the code. The login stays in the
   `codex_home` volume.

Then ask Jarvis for coding work in a project, e.g. *"in my-app, add a dark mode toggle and make
the tests pass"*. He uses `codex.run` (it asks you first, every time, since Codex edits files
and runs commands), waits up to 10 minutes and reports Codex's answer and the files it changed
(`git status`). Longer jobs keep running; `codex.job_status` checks them. Use git in your
projects so you can review or undo what Codex changed. If jobs fail with sandbox errors, set
`CODEX_SANDBOX=danger-full-access` in `.env`: the container itself, with only `~/code` in it, is
then the boundary. Tests: `docker compose run --rm codex node --test test.mjs`.

## Evidence with every answer (OpenNotebookLM)

[OpenNotebookLM](https://github.com/Gamface/opennotebook) (our copy of tom1030507's MIT project)
runs next to HQ on GAMFace16 and answers from your sources with citations. HQ keeps that
evidence instead of flattening it into an answer: each claim keeps the excerpt that supports
it, where it is (page, section, offsets, video timestamp) and whether OpenNotebookLM's own
check found it supported. **Every citation opens the passage from HQ**: a page that fetches the
source and highlights the cited span (`/notebook/passage`), or YouTube at the cited moment.

Install it with `bash hq/setup.sh` in the opennotebook repo (see its `hq/README.md`): it
writes `ONLM_URL`, `ONLM_WEB_URL`, `ONLM_API_KEY` and `ONLM_VAULT_PROJECT` into HQ's `.env`,
then restart the harness.

- **Book research packs.** On a chapter (Books page), **Make the research pack**: a table of the
  chapter's claims, each with its supporting passage, its kind (source, **scripture**,
  **commentary**, or **your own application** when nothing is cited) and your review status
  (approved, needs work, leave out). The book's HQ sources are sent to its notebook project
  ("Book: <title>") first; add more there. The next draft is written from the pack, keeping
  sources and application apart, and each draft records the pack it used (the last 10 packs are
  kept). Jarvis: `books.research_pack`.
- **Watch this for me** (`notebook.watch_video`): a YouTube link is imported into the "HQ ideas"
  project and answered as three separate questions (what the creator claims; what HQ already
  supports, cited against a "HQ capabilities" source built from Jarvis's tools; one small test to
  run on GAMFace16), linking to the cited moments. If the import fails, Jarvis says why and takes
  a pasted transcript.
- **Ask your vault** (`notebook.ask_vault`): answers from the watched vault folder (one folder to
  start, read-only), listing each cited note with its status and date, and flagging a draft
  newer than the latest approved note ("the decision may be about to change").
- **The fallback never passes for an answer.** When OpenNotebookLM's model connection fails it
  returns excerpts only, marked `model_used: "fallback"`. HQ marks every such answer and pack
  with a warning, and the health watch asks it a real question every hour: a notice says when
  its model isn't answering. `GET /api/notebook/status` shows it.

## Fast web research (web.research)

Jarvis's `web.research` tool researches a question on the live web and answers with sources: a
short summary and a table (prices, competitors, Amazon/KDP niches, facts). Ask him things like
*"research the best podcast mics under $100, as a table with price and link"*. It's read-only,
so routines can use it (the **Book niche scout** routine does).

- **Local first:** the `webagent` service ([firecrawl/web-agent](https://github.com/firecrawl/web-agent),
  MIT, pinned) searches and reads several pages at once. Firecrawl's service fetches the pages
  (`FIRECRAWL_API_KEY` in `.env`, from firecrawl.dev) and your Ollama model does the thinking
  (`WEBAGENT_MODEL`, default `qwen3:14b`; it needs good tool calling, so run `models.compare`
  and pick one that passes both JSON checks).
- **ChatGPT as the fallback:** if web-agent isn't set up, fails, takes over 10 minutes or comes
  back with next to nothing, the Codex worker researches it instead with live web search on your
  ChatGPT login (`codex exec --search`, read-only, in an empty folder, no project touched).
- The answer says which one answered. Questions go to Firecrawl or OpenAI, so a question built
  from your private notes asks first, like any tool.
- It can't use your logins or do anything on a site: that's still the **browser agent**.
- Without `FIRECRAWL_API_KEY`, `web.research` uses Codex only. The webagent image is built from
  GitHub the first time (`docker compose up -d --build webagent`).

## Books: novels, ebooks, picture books, puzzle books and plays

**Plays.** Pick **Play / screenplay** on New book, then a **stage play** (12 scenes of about
1,500 words: dialogue as `**NAME:** line`, stage directions in italics) or a **screenplay**
(30 scenes of about 700 words, roughly a feature: `**INT. KITCHEN — NIGHT**` scene headings,
present-tense action, dialogue). The Writer plans a story bible with the cast, settings and
act structure, outlines the scenes for you to edit and approve, then writes them one at a time,
like a novel. Exports (Markdown, EPUB, PDF, KDP) work the same, with "Scene 1: …" headings.

**In your vault** (off by default: books, plays, Drive and Telegram belong to Jarvis Studio on
the S8, and two writers in the shared vault make duplicates; set `VAULT_BOOKS=on` in `.env` if
HQ takes books over). When on, every book and play is also written as Markdown into your vault
(the NAS), a few seconds after each change: `Books/<Title>/` or `Plays/<Title>/`, with `<Title>.md` (the
manuscript, with front matter: kind, status, words, `hq_id`), `<Title> - Plan.md` (the brief,
story bible and outline) and `cover.png` when there is one. Renaming a book moves its folder.
They're readable in Obsidian and go to the NAS and the vault's GitHub backup. Edit books in HQ:
the vault copy is replaced when the book changes. Deleting a book in HQ leaves its vault copy.
Each book's page shows where it is; **Save all to vault** on the Books list writes them all now
(HQ also does this when it starts). Only a mounted vault (one with its `HQ` folder) is written
to. These folders are outside `HQ/`, so the brain
doesn't load whole manuscripts as canon.


The **Books** page (book icon) makes whole books: novels, nonfiction ebooks, children's
picture books and puzzle books. They can be written from a short brief or **repurposed
from your own content**, and come out as EPUB, Markdown, a print PDF, or **KDP paperback
files with a listing kit**. It's built so a local model with an 8K context can finish a
full-length book.

### How a book is made

1. **Brief.** The kind of book, what it's about, audience, style and voice, how many
   chapters, pages or puzzles, and how long each is.
2. **Plan.** The Writer writes a **story bible** (novels: characters, setting, style guide,
   and the ending, planned up front), a **book plan** (ebooks: reader promise, voice, chapter
   pattern), a **character and style sheet** (picture books) or a **theme sheet** (puzzle
   books). Then an **outline**: chapters with beats, picture-book pages with their text and
   picture, or the puzzles themselves.
3. **You review.** Nothing is written until you approve the outline. Rename, rewrite,
   reorder, add or remove items, then approve. The plan can be edited at any time.
4. **Write.**
   - Chapters are written in order. Each one sees the plan, the outline, a continuity note
     for every earlier chapter and the end of the one before, shrunk to fit the context.
   - Short chapters get up to two "keep going" calls.
   - Picture-book pages get one illustration each. Puzzle books get one story per puzzle.
5. **Revise.** Edit any text by hand, **Rewrite** with a note ("more dialogue"),
   **Draw again** (picture books) or make a **New puzzle** for the same scene.
6. **Download.** EPUB (with the cover, and pictures for picture books), Markdown, or a PDF
   at 5×8, 5.5×8.5, 6×9, A5, 8×10, 8.5×8.5 or 8.5×11 in. Downloads work part-way through.

### From your own content (repurposing)

Under **Start from my own content** (or **Your content** on a book's page), add:

| Source | How it's read |
| --- | --- |
| Web pages, blog posts | Fetched with the browser's address checks on every redirect (no private-network addresses). Menus, headers, footers, sidebars and scripts are dropped. |
| Public Google Docs | Exported as text. Share it as "Anyone with the link". |
| YouTube videos | Their captions (your own, else the automatic ones). If YouTube refuses, add the audio as a recording or paste the transcript. |
| PDFs, Word (.docx), text or Markdown files | Read here. Scanned PDFs need OCR first. |
| Recordings | Transcribed on your PC (Whisper, or the Transcriber model). Up to about 13 minutes each. |
| Pasted text | Used as it is. |

- **Large sources are read in parts.** Over 12,000 characters, the sources are cut into
  parts of about 3,500 characters, and the Writer takes notes on each part (one step per
  part). The plan and outline are made from the notes.
- **Each chapter gets its passages.** The outline says which parts each chapter draws on,
  and the chapter is written from those passages in full. When a chapter names none, the
  parts that best match its title and beats are used.
- **Stay true to my content** (on by default): the Writer keeps your facts, examples and
  voice, reorganizes and smooths them into book form, and adds nothing that isn't in them.
  Turn it off to use your content as a starting point the Writer may expand.

### Children's picture books

- The plan is a character sheet: each character's look in one exact sentence ("a small round
  hedgehog with a red knitted scarf"), plus one line of art style (yours, if you gave one).
- The outline writes the whole story page by page: the words on the page (40 by default)
  and what the picture shows.
- Each page's picture is made by the picture tool (ComfyUI on your PC; see *Pictures*). Every
  picture gets the same style line, the same character descriptions word for word and the
  same seed, which keeps the characters recognisable. It's not a guarantee: some pages may
  need **Draw again**. You can edit the style and characters on the book's page.
- Untick **Make pictures with the picture tool** to finish without pictures (for example to
  add your own). Without the tools service, the book pauses at the first picture and says so.
- The print layout is the picture across the top 72% of the page and the text below in
  large type. Default trim is 8.5×8.5 in.

### Puzzle books

- **Whodunit cases** (suspect, place, weapon, and arrival time from medium up) or **logic
  grid puzzles**. Easy is 4 people and 3 categories, medium 4 and 4, hard 5 and 4.
- **The logic is all code** (`src/hq/puzzles.ts`). A random solution is picked, true clues
  are drawn from it ("is either … or …", "arrived exactly 30 minutes before", "is not …"),
  and a solver keeps adding clues until **exactly one answer** is left. Then it drops every
  clue that isn't needed.
- The Writer only names things (suspects, rooms, weapons, or categories for logic grids)
  and writes each puzzle's opening story. **It is never shown the answer or the clues**,
  so it can't give the answer away or contradict the clues. Names it gets wrong (repeats,
  too few) are replaced with built-in ones.
- Each puzzle page has the story, the suspects, the facts, the clues and a solving grid.
  The answer key (culprit and full solution) comes at the back. Default trim is 8.5×11 in.
- Making a hard puzzle takes a few seconds of solving per puzzle.
- **Word searches** (themed word lists): the Writer picks the topics and words, and code hides
  them in the grid (easy 12×12 across and down, medium 15×15 with diagonals, hard 17×17 in any
  direction, backwards included). Each one opens with a short themed intro; the answer key
  shades the words.
- **Sudoku**: no model at all. Code fills a grid and takes numbers away only while it still has
  exactly one solution (easy 40 given, medium 32, hard 26). One per page, answers at the back.

### Find a niche (research)

**Find a niche** on the Books page researches a niche before you write:

1. **Demand.** It asks Amazon for search suggestions for your niche, then niche + a … niche + z
   (27 requests, books or Kindle). A phrase Amazon suggests early, and for many letters, is
   one buyers type often. **Demand** is relative to the strongest phrase, not a search
   volume: only paid tools have those.
2. **Competition.** For the 8 strongest phrases, the browser sidecar opens Amazon's results
   page (a throwaway profile, no pictures downloaded, a pause between pages). It reads each
   organic listing's reviews, rating and price, and leaves sponsored listings out of the
   numbers. You get the median review count, the share under 100 reviews, the average price
   and the titles you'd be up against. Sales ranks aren't read (that means opening every
   product page).
3. **Opportunity** scores demand against competition: high demand with a low median and
   many listings under 100 reviews scores best.
4. **Book ideas.** The Writer proposes three concepts from the numbers: kind of book, the
   phrase it targets, its angle against the existing titles, audience and a brief. It's told
   to use only the measured numbers. **Start this book** opens a new book with all that
   filled in.

- If Amazon shows a robot check, competition stops there and says how many phrases it read.
  Run it again later. Without the browser sidecar only demand is read.
- Amazon changes its pages: if no listings can be read, the research says so and the
  parser in `src/hq/research.ts` (`parseResults`) needs updating.
- **Etsy** (for printables, planners and digital downloads) uses Etsy's official API with
  your free key. Create an app at etsy.com/developers and put its keystring in `ETSY_API_KEY`
  and its shared secret in `ETSY_SHARED_SECRET` in `.env` (Etsy wants them sent as
  `keystring:secret`; a combined value in `ETSY_API_KEY` works too).
  - It reads the niche's top 100 listings, takes the multi-word phrases at least two sellers
    tagged them with, and searches each phrase. That's about 9 of the 5,000 calls a day a
    key allows.
  - **Demand** is the median favourites of a phrase's top listings, and **competition** is how
    many listings match it. Etsy's API doesn't report sales.
  - The browser isn't used.
- Etsy's **Dev MCP server** (`mcp.api.etsycloud.com`) only answers questions about Etsy's API
  documentation; it returns no listings. The Printing Press `etsy` CLI adds stored snapshots
  and trends on top of the same key, if you want deeper Etsy research later.
- Research is saved in `data/research/`. API: `GET/POST /api/research {seed, market: books|kindle|etsy, project}`,
  `GET/DELETE /api/research/:id`.

### Amazon KDP paperback files

**Make interior + cover** on a book's page (needs the browser sidecar, like the other PDFs):

- **Interior.** Mirrored margins with KDP's minimum inside margin for the page count
  (0.375 in up to 150 pages, 0.5 to 300, 0.625 to 500, 0.75 to 700, 0.875 above). The book
  is printed until the margin matches its real page count. Short books are padded to KDP's
  24-page minimum (picture books get a "This book belongs to" page). Picture books are
  laid out with bleed (0.125 in wider, 0.25 in taller), so choose **Bleed** in KDP.
- **Cover.** One page with back, spine and front, plus 0.125 in bleed all round. The spine
  width comes from the page count and paper (white 0.002252, cream 0.0025, colour 0.002347
  in per page). It has spine text only from 80 pages, as KDP requires.
  - The back cover has the listing's back-cover text, with the barcode area left clear.
  - The front uses your cover picture (picture books: the first illustration), or a
    typographic design. Tick **The cover already has its title** when the picture is a
    finished cover with its own lettering: it's printed as it is, with nothing on top.
  - **Cover colours** (background, accent, text) set the back, spine and title band. Pick them,
    press **Match the cover picture**, or leave them to be chosen from the title.
  - **Ebook cover (1600×2560)** in the Download box makes the Kindle / ebook-store cover as a
    JPEG: your cover picture with the title and author over it (as it is, for a finished cover),
    or a typographic cover in the cover colours. Jarvis can make it too, and set or match the
    cover colours (`books.set_cover`, `books.make_ebook_cover`).
  - The notes say when the cover picture is **under 300 dpi** in print and what size KDP
    wants. **Upscale cover 4×** fixes that on the graphics card (Real-ESRGAN in ComfyUI, see
    *Studio → Pictures*) and saves the result as the cover.
- KDP's previewer has the final word: check both files there before publishing.

### Listing kit

**Write the listing** writes the following, each with a copy button:

- A store description in the simple HTML KDP accepts (other tags are removed).
- Back-cover text.
- Seven keyword phrases. Ones with "free", "bestseller" and the like are dropped.
- Three browse categories.
- A subtitle suggestion if the book has none.

The listing runs as the book's next step. KDP asks whether a book's text or images are
AI-generated: say yes for what the Writer and the picture tool made.

### Running

- **The Writer agent** is a row on the Team page (main local model, temperature 0.8). Give it
  a cloud model for better prose (`switch writer to claude`). Spend caps, fallbacks and
  projects kept on this PC apply as for every agent.
- **It never blocks your cards.** Each step (a note on one source part, the plan, the
  outline, one chapter, one picture, the listing) runs from the queue only when no card is
  waiting. The book is saved after every step: a restart, **Pause** or a failed call loses at
  most that step.
  - A failed step is tried once more, then the book pauses with the reason.
  - `BOOK_STEP_TIMEOUT_MS` (30 minutes) limits one step.
- **What you'll still need to do:** read and edit it. Local models drift, repeat phrases and
  invent things. The plan, the outline gate and the continuity notes keep drift down, but
  they don't replace an edit. Ebook chapters are told not to make up statistics, studies or
  quotes, but check every fact before you publish.
- Books are saved as JSON in `data/books/`. Pictures and PDFs go in `data/files/` (and appear
  in the Gallery). The cover is a picture you upload.

API: `GET/POST /api/books` (`kind`: `novel|ebook|picture|puzzle`, `brief`, `title`, `author`,
`genre`, `audience`, `style`, `chapterCount`, `chapterWords`, `trim`, `faithful`, `artStyle`,
`pictures`, `puzzleType`: `mystery|logic`, `difficulty`, `project`, `start`),
`GET/PATCH/DELETE /api/books/:id` (PATCH: `bible`, `chapters` as `[{from?, title, beats, text?, note?}]`,
`art`, `faithful`, `trim`, `cover`, `paused`, …), `POST /api/books/:id/approve`,
`POST /api/books/:id/replan {what, force?}`, `POST /api/books/:id/chapters/:n/rewrite {note, part: text|picture|puzzle}`,
`POST /api/books/:id/sources` (`{kind: "url", url}`, `{kind: "text", text, name}`,
`{kind: "pdf"|"audio", upload}`, `{kind: "docx", data, name}`), `DELETE /api/books/:id/sources/:sid`,
`POST /api/books/:id/listing`, `POST /api/books/:id/kdp {trim, paper: white|cream|color}`,
`GET /api/books/:id/export/epub|md|html`, `POST /api/books/:id/pdf {trim}`.

## Home and the new look

The dashboard opens on **Home**: a greeting (click your name to set it), the **Jarvis**
orb (press the mic to say a task, press again to send; it's transcribed on your PC; or
type one and press Run), **System** (VRAM in use from Ollama against `GPU_VRAM_GB`, the
speed of the last answer, running and queued cards, loaded models), **Brain** (memories,
vault notes and when the vault last changed, which services are on), **Team** (each
agent's model and what it's doing), **Board** (counts, the running card with Open and
Cancel, what's up next), **Hive mind**, **Routines** and **Memory**.

Pages are on an icon rail down the left (Home, Console, Board, Routines, Skills, Assets,
Files, Team; Projects at the bottom). On a phone there's a tab bar instead: Home, Board,
a mic button, Console and a menu with every page. Home and the Board are laid out for
phones; the other pages are built for desktop and stack or scroll on a small screen.
The mic needs https or localhost (browsers block it on plain http addresses).

The whole dashboard is near-black with a red accent. The colours are set once in
`ui/src/index.css` (`@theme`): change the `slate` and `cyan` scales there to restyle
every page.

## Annotate (point at things in the browser)

In the Console's **Browser** tab, press **📌 Annotate** and click things on the live page:
each click pins the element under it (numbered, outlined, with a small picture). Add a
note to any pin ("click this", "use this price", "what does this mean?") and a message,
then:

- **Send to the agent** (while a card's agent is browsing): it reads your message and pins
  before its next step, and can act on exactly what you pointed at by using the pin as
  its target (`"target": "#1"`). Clicks and typing still go through approvals, and
  password, payment and ID fields are still refused.
- **Make a card**: a new browser card that starts on the same page with your pins
  described, and the same profile in a profile window (its sign-ins are saved first;
  the card takes the profile over, so your window closes when it starts).

Pins never read what's typed in fields. They're lost when the page changes (the agent is
told so). Esc or 📌 leaves Annotate. Clicks in the Browser tab (Annotate and Take over)
are now measured on the picture itself, so they land right however the panel is shaped.
(An idea from Agent Zero.)

API: `POST /api/browser/:id/inspect {x, y}` (page pixels, 1280×800),
`POST /api/browser/:id/annotate {message, pins: [{n, note}], mode: "agent" | "card"}`,
`POST /api/browser/:id/pins/clear`.

## Model presets

Saved team setups: which model (and fallback) each agent uses, switched in one go.

- **Built in:** **All local** (every agent on its default local model) and **Fast** (every
  agent on `OLLAMA_FAST_MODEL`; vision and audio keep models that can see and hear). Fast
  only appears when the fast model differs from the main one, so set
  `OLLAMA_FAST_MODEL=qwen3:4b` in `.env` to get it.
- **Your own:** set the agents up on the Team page (say, cloud models for Jarvis and the
  Coder), then **Save the current setup as a preset** ("Best quality"). **Update** stores
  the current setup in it again; Rename and Delete do what they say.
- **Switching:** the **Models** picker at the top of every page, **Apply** on the Team page,
  or type "use preset fast" (also "switch to the local preset") in a card or on Telegram.
  Local-only agents keep a local model when a preset would give them a cloud one; you're
  told which.
- **Per project:** pick a preset in a project's settings and its cards use those models,
  whatever the team is switched to (other cards are unaffected). A project kept on this
  PC still replaces cloud models with local ones.

API: `GET/POST /api/presets`, `PATCH/DELETE /api/presets/:id`, `POST /api/presets/:id/apply`;
`preset` on projects; `/api/system` reports the active preset.

## Workspaces and undo (time travel)

The Coder and File agents can now edit real files, and every change can be undone
(Agent Zero's "time travel" idea).

- **Workspaces.** Each project has a folder its agents may edit: `data/workspaces/<project>`
  by default (`general` for General), or a folder you name in the project's settings. To
  let them work on your own repos, mount the folder that holds them in
  `docker-compose.yml` (`- ~/code:/workspaces`), set `WORKSPACES_DIR: /workspaces`, and
  give the project the repo's folder name.
- **Per card.** Tick **Edit files in the workspace** on a card. The agent sees the file
  list and the contents of the files you name (or the whole workspace when it's small;
  `WORKSPACE_CONTEXT_CHARS`, 12,000 by default for an 8K context), and writes whole files
  in ```` ```file path=… ```` blocks (```` ```delete path=… ```` deletes). Mission Control
  writes them after the answer. Teammates' blocks count too when Jarvis delegates.
- **Never touched:** paths outside the workspace (no `..`, no absolute paths, no symlinks
  leading out), secret files (`.env`, keys, `.npmrc`, credentials, `.git/`), binary files,
  files over 256 KB. Read-only cards and routines never write.
- **Undo.** Each card's edits are one change set: see it on the card (**File changes**,
  with diffs) or on the **Files** page (the project's whole history, plus a file viewer).
  **Undo** puts the files back as they were. If a file changed since (a later card or
  your own edit), it asks first, and the overwritten version stays in the history.
  Undoing an undo redoes it. Notes the agents save to your vault (and routine notes)
  are recorded the same way, so they can be undone too.
- Contents are kept by hash in `data/blobs`; the last 5,000 change sets are kept.
- Workspace files go to the Coder's model like the rest of the request (secret files
  never do). For code that mustn't reach a cloud model, use a project kept on this PC.

API: `GET /api/changes?project=&task=`, `GET /api/changes/:id` (diffs and conflicts),
`POST /api/changes/:id/undo` (`{force: true}` past conflicts), `GET /api/workspace?project=`,
`GET /api/workspace/file?project=&path=`; `workspace` on cards, `changes` in card summaries.

## Projects

Separate workspaces on one Mission Control (an idea from Agent Zero, MIT). Pick the
project in the switcher at the top of the page; **Manage projects…** creates and edits them.

- **Instructions.** Each project has instructions every agent follows on its cards ("Gamface
  is a mobile gaming app; write in a playful voice; the repo is …"). A note in your vault at
  `HQ/projects/<project name>.md` is added too (private, like the other vault notes).
- **What stays inside a project:** memories (facts the memory model marks as being about the
  project; facts about you in general stay General), the activity log, skills, assets, its
  own brand (optional; otherwise the General one), browser sign-ins (profiles you assign to
  it) and routines. Anything in **General** is shared with every project.
- **Kept on this PC.** Tick it and every model call for that project uses a local model,
  whatever the agents' settings say (enforced in the gateway, like the local-only lock),
  and everything it learns stays in the project.
- **Sign-ins.** A project's profiles can't be used by other projects' cards or routines. If
  the default profile belongs to a project, other cards browse without sign-ins.
- **Moving and tidying.** Move a card from its detail view (not while it runs). Archive a
  project to hide it (its cards stay). Deleting needs an empty project (no cards, assets,
  skills or routines left); its memories and brand are deleted with it.
- The board, history search, Hive Mind, Memory, Skills, Routines and Assets show the chosen
  project (its own items plus General ones); **All projects** shows everything, with a
  coloured project tag on each card.

API: `GET/POST /api/projects`, `PATCH/DELETE /api/projects/:id`; `project` on cards,
routines, skills, assets and memories; `?project=<id>|general` on `/api/hive`,
`/api/memories`, `/api/search` and `/api/assets`; `PUT/DELETE /api/brand?project=<id>`.

## Tools (MCP servers)

Agents can use outside tools: MCP servers such as the ones
[CLI Printing Press](https://github.com/mvanhorn/cli-printing-press) prints for an API or
website, or a search API. The **Tools** page (wrench icon) lists them, shows which are
read-only and which change things, and lets you try any read-only tool.

Installed:

| Server | Tools | Key |
|---|---|---|
| `wikipedia` | `search`, `article` (written for Mission Control) | none |
| `brave` | `web_search`, `news_search` through the Brave Search API, so agents can search without search-engine pages and their bot checks (written for Mission Control) | `BRAVE_API_KEY` in `tools/.env`: get a free key at api-dashboard.search.brave.com, then `docker compose up -d tools`. Without it the tools say how to set it up |
| `espn` | `today`, `scores`, `odds`, `trending`, `compare`, `transactions`, `boxscore`, `recap`, `news_list`, `teams_list`, `teams_get`, `teams_schedule` ([Printing Press library](https://github.com/mvanhorn/printing-press-library), built from a reviewed, pinned commit) | none |

ESPN's `standings`, `leaders`, `injuries`, `scoreboard_get` and `rankings_get` are left out:
their results are 0.2–2.4 MB and ignore `select`, so they always exceed the size limit.
The `demo` server is still there, switched off (`"enabled": false`).

- **Jarvis Tools** is the teammate that uses them. It sees the installed read-only tools
  (names, descriptions, parameters), calls one per step, reads the result and answers only
  from what the tools returned. The card shows every call (`🔧 demo.time {}` and its result).
  Loop guards: a failed call gets one retry, the same call right after it worked is skipped,
  a tool that doesn't exist is skipped, and three skips force an answer (`TOOLS_MAX_STEPS`,
  default 6). Its model is set on the Team page like the others.
- **Routing and handoffs.** The router and Jarvis learn what the installed tools do (checked
  again every 5 minutes); auto cards that a tool clearly answers go to Tools, and Jarvis can
  hand work over with `@tools: …`. With no tools installed, the Tools teammate isn't offered.
- **Private context asks first.** Jarvis always sees your hive log and memories, so before a
  handoff's tool calls go outside, Mission Control checks whether the handoff repeats anything
  from them that isn't public (your own request, the instructions and the tool list are public):
  names and other proper nouns, specific numbers and identifiers (3+ digits, emails, links,
  codes), and five-word phrases copied from your memories, vault notes or private skills. If it
  does, each call waits for your approval and says what it carries ("its instructions include
  Patel, 48213 from your private notes…"). If not, read-only calls just run and the card says
  so. A private skill attached to a Tools card also makes its calls ask. The check can't see a
  paraphrase in plain words ("a peanut allergy" from "allergic to peanuts"); set *Tool calls from
  private context* on the Team page to allow or block, as you prefer. The rule that a local lead's
  teammates stay on local models is unchanged.

- **The tools service** (`tools/`, the `tools` container) starts the servers listed in
  `tools/tools.json` and lets the harness list and call their tools. It has internet for
  the tools but sees none of your files and none of Mission Control's keys. Only the harness
  can reach it, and the harness refuses any request that comes from it, so a tool can't call
  back into Mission Control.
- **Adding a tool:** install its program in `tools/Dockerfile` with a fixed version, add it to
  `tools/tools.json`, put any API key it needs in `tools/.env` (named in that server's `env`),
  then `docker compose up -d --build tools`. Only the variables a server names reach it.
- **Read-only tools just run.** A tool counts as read-only when its server is marked
  `"readOnly": true`, when the tool says so itself (MCP `readOnlyHint`), or when
  `tools.<name>.readOnly` says so.
- **Tools that change things ask first.** Each call waits for your approval on the dashboard
  (or in Telegram) and shows exactly what would be sent ("use demo.add_note, which changes
  things, with {"text":"buy milk"}"). A declined call isn't made, and the agent says so in its
  answer. Set *Tools that change things* to allow or block in the Team page's approvals section.
  A tool that may delete or overwrite something (MCP `destructiveHint`, which counts as true
  unless the tool says `false`) is high risk: it always asks, and "approve for this card" doesn't
  cover it. The tools service only runs a change when the harness says it was approved.
- **Routines and read-only runs** never see tools that change things: nobody is there to
  approve a routine's call, and read-only means read-only. The card says what was left out.
- Tool output is treated like a web page: untrusted, and cleaned of private-context markers
  and secrets before anything sees it.
- **Per-server settings in `tools.json`:** `notes` (tips the agent sees with that server's
  tools, like ESPN's sport/league pairs), `only` (an allowlist of the server's tools),
  `tools.<name>.enabled` / `.readOnly`, `hideParams` (parameters the agents never see or set,
  like a CLI's `--no-color`), and `defaults` (sent on every call to tools that have them, like
  ESPN's `agent: true`), and `timeoutMs` (how long one call may take, up to 10 minutes; the
  images server uses this).
- After changing `tools/Dockerfile` or `tools/tools.json`, use `docker compose up -d --build tools`
  (or `--force-recreate`); a plain `restart` once left the harness unable to find the container.

API: `GET /api/tools` (servers and tools; `?fresh=1` skips the one-minute cache),
`POST /api/tools/call { server, tool, args }`. The tools service: `GET /tools`, `POST /call`,
`GET /health`.

### Its own code and GitHub (code and github servers)

Questions about Mission Control's own code ("check your own code for TODOs", "how does routing
work in your code?") and about GitHub ("any open pull requests?", "what did the last commits
change?") go to the Tools agent when these servers are installed.

- **code** (`tools/code-server.mjs`, read-only): lists, reads and searches the GAMFace-HQ
  repository's files, and shows recent commits and their diffs. It reads through git from the
  repository's `.git` folder, mounted read-only at `/code.git` in the tools container, so it
  sees **committed** code only: uncommitted edits aren't there, and the git-ignored `.env`
  files and `data/` (keys, notes, cards) can't be reached. Paths start at the repository root
  (`mission-control/src/hq/team.ts`). Commit to let HQ see a change.
- **github** (GitHub's own `github-mcp-server` v2.1.0, built into the tools image): read-only
  (`--read-only`) repositories, files, branches, commits, issues, pull requests and Actions
  runs. It needs a token: create a **fine-grained personal access token** at
  github.com → Settings → Developer settings → Fine-grained tokens, limited to the repositories
  HQ may see (e.g. only `Gamface/GAMFace-HQ`), with read-only permissions for Contents,
  Metadata, Issues, Pull requests and Actions. Put it in `mission-control/tools/.env` as
  `GITHUB_PERSONAL_ACCESS_TOKEN=…` (that file is git-ignored and only the tools container reads
  it), then `docker compose up -d --force-recreate tools`. Without it, the Tools page shows the
  server as not running ("authentication required"). To let HQ open issues or comment later,
  drop `--read-only` in `tools/tools.json` and give the token write permissions; every
  change then asks you first, like any tool that changes things.

### Pictures (images server, ComfyUI on your graphics card)

"Make a picture of…", "create a photo of…", "draw a logo…" go to the Tools agent, which calls
`images.generate_image`. The picture is saved as a file on the card (`data/files/*.png`) and shown
there; the agent only says what it made. Asking about a picture you attached still goes to Vision.
With no picture tool installed, Jarvis says plainly that it can't make pictures.

AI video clips (LTX-Video in ComfyUI) were tried and taken out on 19 Nov 2026: on this PC (31 GB
RAM, AMD card) a clip needs ~13–14 GB of free RAM because the AMD driver keeps much of the model
in "shared GPU memory", and running out of RAM stalled WSL and damaged its disk once. Videos are
made with Remotion only (see Videos). `%USERPROFILE%\.wslconfig` still caps WSL (and with it
Docker) at 9 GB plus 8 GB of swap, so ComfyUI keeps room for pictures.

- **What does the drawing:** ComfyUI from the Comfy Desktop install on Windows
  (`%LOCALAPPDATA%\Comfy-Desktop\ComfyUI-Installs\GAMFace`, AMD ROCm build) with Z-Image Turbo
  (`z_image_turbo_bf16.safetensors`, `qwen_3_4b.safetensors`, `ae.safetensors` in
  `ComfyUI-Shared\models`). It listens on 127.0.0.1:8188 only; containers reach it as
  `host.docker.internal:8188` through Docker Desktop.
- **Starts with Windows:** the scheduled task *Mission Control ComfyUI* runs 30 seconds after
  you log in. It runs a copy of `tools/comfyui/start-comfy.ps1` kept at
  `%LOCALAPPDATA%\Comfy-Desktop\start-comfy-hq.ps1` (WSL may not be up yet at login), so after
  editing the script here, copy it there again. Start it by hand with
  `Start-ScheduledTask "Mission Control ComfyUI"`; turn auto-start off with
  `Disable-ScheduledTask "Mission Control ComfyUI"`.
  It runs hidden; logs go to `%LOCALAPPDATA%\Comfy-Desktop\hq-logs`. Starting it twice is safe.
  Don't open the Comfy Desktop app at the same time (same port).
- **Speed:** about 95 seconds for a 1024×1024 picture on the RX 9060 XT (the first one after
  starting takes a little longer while the models load). Sizes: square, landscape, portrait,
  wide, small (768×768, faster).
- **Why it's slow (AMD bug):** with ROCm 7.14 / torch 2.12 on Windows, hipBLASLt crashes ComfyUI
  (access violation) on every float32 matrix multiply and on small attention, which every text
  encoder does. The start script switches it off (`ROCBLAS_USE_HIPBLASLT=0`,
  `TORCH_BLAS_PREFER_HIPBLASLT=0`); everything then works, about 10x slower. Retest after a
  Comfy Desktop update: start ComfyUI without those two settings and make one picture.
- If ComfyUI isn't running, the card says so and how to start it.

## Voiceovers, captions, assets and templates

Videos can now talk, show captions in sync, use your real logos, pictures, clips and
music, and follow your brand.

- **Voiceovers.** Ask for one ("…with a voiceover", "a narrated explainer") and the Coder
  writes the narration as well as the scene. The **voice service** speaks it with
  [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) (Apache-2.0, runs on the CPU), and
  the video becomes at least as long as the narration. Pick the default voice and speed
  on the **Assets** page (▶ plays a sample); a scene can choose another with `voice=` in
  its first line. Replies and fixes keep the same narration unless it's rewritten.
- **Captions.** Ask for captions or subtitles and they appear word by word, in sync,
  because [faster-whisper](https://github.com/SYSTRAN/faster-whisper) (MIT) listens to the
  voiceover and times every word. Captions show the narration's own spelling. Styles:
  karaoke (default), pop or block, set on the Assets page.
- **Your own recording.** Attach a recording and say "use my recording" (or "caption my
  recording"): it becomes the soundtrack, the video lasts as long as it does, and its
  words are timed for captions.
- **Asset dictionary** (**Assets** tab). Upload logos, pictures, B-roll clips, music,
  sound effects and fonts, and describe each one. When you ask for a video, the assets
  whose name, description or tags share words with your request go to the Coder, which
  uses them by id instead of inventing visuals. Music is only added when you ask for
  music; it plays under the whole video (quieter under a voiceover), and its beats are
  found automatically so visuals can hit them. Files are checked by their bytes; limits:
  pictures 10 MB, audio 30 MB, clips 80 MB, fonts 5 MB, 300 assets.
- **Brand.** Name, tagline, five colours, font (a system font or one you uploaded), logo,
  voice and caption style. The templates and pieces use them automatically.
- **Templates.** Every scene can import Mission Control's kit (`video/mc.tsx`): ready-made
  templates the Coder only fills in, which makes videos far more reliable from local
  models: `Promo` (title, points, call to action), `Explainer` (numbered steps), `Social`
  (vertical shorts with big captions) and `Quote`. Plus pieces for custom scenes:
  `TitleCard`, `KineticText`, `BulletList`, `LowerThird`, `Media`, `Logo`, `EndCard`,
  `Background`, `Captions`, `Section`, and `useBeat()`, `cueFrame()` to time visuals to
  the beat or to a spoken word. Ask for "vertical", "reel" or "TikTok" for 1080×1920.
- The voice service (`voice/`, the `voice` container) is built once with internet: it
  downloads Kokoro (about 330 MB) and the Whisper model (`VOICE_WHISPER_MODEL`, default
  `base.en`; `small.en` times words more accurately but is slower). At runtime it's on the
  same private network as the video service: no internet, none of your files. Speaking
  takes about a second per sentence on the CPU.

API: `GET/POST /api/assets`, `PATCH/DELETE /api/assets/:id`, `GET /api/assets/:id/file`,
`POST /api/assets/:id/beats`, `PUT /api/brand`, `POST /api/voice/preview`. The voice
service: `POST /speak`, `POST /words`, `POST /beats`, `GET /health`.

## Skills and history search (Phase 6)

**Skills** are reusable procedures the agents follow when a request fits (an idea from
Hermes Agent). They're learned from your own finished work, and nothing is used until you
approve it.
- After a complex card (Jarvis delegated, the browser took 4+ steps, or you replied to
  it), your local **Memory** model drafts a skill from it when nothing else is running:
  a name, when to use it, which agents use it, and general numbered steps. You can also
  press **✨ Make a skill** on any finished card. A notice tells you a draft is waiting.
- **Skills** page: edit a draft and **Approve** it, or **Discard** it. A draft named like
  an existing skill is shown as an update and merges into it. Switch skills on and off,
  edit or delete them, or add your own (those are on straight away). Turn off automatic
  drafts there too.
- When a request shares at least two words with an active skill's name or description,
  and the skill is for that agent, it's added to the agent's instructions for that
  request (at most two). The output says "[Using skill: …]". Teammates Jarvis delegates
  to get their matching skills too.
- Skills drafted from private material (vault notes, memories, attachments) are marked 🔒
  and withheld from cloud models. Read-only runs, routines, voice and evals never draft
  skills.

**History search:** the box on the Board searches every card's request, replies and
answer, removed (archived) cards included. Words match as prefixes; put "an exact
phrase" in quotes. Click a result to open the card; archived cards have **Put back on
the board**. Cards from before this update are indexed on first start.

API: `GET/POST /api/skills`, `PATCH/DELETE /api/skills/:id`, `POST /api/skills/:id/approve`,
`PUT /api/skills/settings` (`{ auto }`), `POST /api/tasks/:id/skill`, `GET /api/search?q=`,
`POST /api/tasks/:id/restore`.

## Browser profiles and taking over (Phase 5)

Each **browser profile** is a separate set of sign-ins ("main", "shopping", "work"…). Its
cookies are loaded into a fresh, isolated browser context when a run starts and saved
back when it ends, so a login survives restarts of Chrome and Mission Control.
- **Browser tab → Profiles:** add a profile, make one the default, delete one, or
  **Open** it to sign in to sites yourself (type a page address first). You're at the
  controls: click the screen, type, scroll, use the address bar, then **Close & save**.
- **Cards** browse with the default profile, or pick one ("Browse signed in as") in the
  new-card form. **Routines** that may act can pick one too. Read-only runs never use a
  profile: they always get a throwaway one.
- **Take over:** while an agent is browsing, **Take over** pauses it after its current
  step. You can click, type, scroll and go to addresses; nothing you do asks for
  approval. **Hand back** and the agent looks at the page again and carries on. The
  card's time limit is paused meanwhile, and the browser comes back to the agent by
  itself after `TAKEOVER_TIMEOUT_MIN` (30) minutes.
- **The agent can ask for you:** when a page needs a sign-in, a code or a check, the
  agent hands off ("Please sign in to …"). The request shows in the bar at the top of
  every page (and in Telegram) with **Go to the browser**.
- Agents still never type passwords or payment details themselves (Phase 4): that's what
  taking over is for.
- Sign-ins are saved in `data/profiles/`, readable by you only. Set `PROFILE_SECRET` to
  encrypt them (AES-256-GCM); keep it, because profiles saved with it can't be read
  without it.

API: `GET/POST /api/profiles`, `PUT /api/profiles/default`, `DELETE /api/profiles/:name`,
`POST /api/profiles/:name/open` (`{ url? }`), `GET /api/browser/sessions`,
`POST /api/browser/:id/takeover`, `/handback`, `/close` (profile windows) and `/input`
(`{ type: "click", x, y }`, `{ type: "type", text }`, `{ type: "key", key }`,
`{ type: "scroll", dy }`, `{ type: "navigate", url }`, `{ type: "back" }`).

## Decision Inbox and Plan Markup

The **Inbox** page (second icon; a badge counts what's waiting) is one place for everything
that needs you, from every card, in three parts:

- **Questions.** An agent that needs a decision no longer stops and waits. It makes its best
  assumption, says which one, finishes what it can, and leaves you a question with clickable
  options (plus *Something else…* and a note). Answer whenever you like: the answer goes back
  to that card as a reply and the card carries on from there. A card that asked two questions
  gets both answers in one go; a card that's busy gets them as soon as it finishes. Approvals
  (which do pause a card) are counted here too and stay in the bar at the top of the page.
- **To review.** Plans waiting for your markup, and results from cards marked *I'll review the
  result*, with **Accept** right there.
- **Finished work.** What the team got done in the last 3 days.

**Plan first** (a new checkbox on a card): the first run only writes a plan — no handoffs, no
file edits, no video or PDF — and the card waits in Review (`plan v1 · review in Inbox` on the
board). In the Inbox, open the plan and mark it up: select words and choose **Comment**, **Cut**
or **Replace**, or use a step's 💬 ✂ ⇄ buttons (handy on a phone). **Show result** previews the
plan with your edits made. Then:

- **Send back for changes**: your markup and note go to the agent, which writes version 2.
- **Approve & run**: your cuts and replacements are made, your comments go along, and the same
  card does the work (Jarvis may delegate again). Cards that depend on it wait until then.

Replying to a card whose plan is waiting also asks for a new version. Reviewing a version
that has since been replaced is refused, so your markup always matches what you saw.

How agents ask: they end their answer with `<ask options="A|B|C">Question?</ask>` (at most
2, 2–5 options each; no options means an open question). Mission Control takes these out of
the answer, posts them to the Inbox and adds a line naming them. Routines, voice and eval runs
don't ask (nobody is there to answer). Questions live in the `questions` table beside the cards.

**Answering from Telegram.** With Telegram set up, each new question also goes to the card's
chat (or the first allowed chat for cards started elsewhere) once the card's answer is out:
- **Tap an option** to answer. The buttons go away and the bot says what happens next: the card
  runs again, or waits until you answer its other question, or gets it once it finishes.
- **✍ Something else…** opens a reply box; **reply to the question** (or that box) with your own
  answer. A question with no options opens the reply box straight away.
- `/questions` lists what's waiting, `/answer <code> <your answer>` and `/dismiss <code>` work
  too. What you type is the answer as written (a typed "2" is "2", not option 2).
- A reply to a question that was already answered (on the dashboard, say) is refused, never
  turned into a new task. Plain messages that aren't replies still start tasks as before.
- Cards started from Telegram send their new answer back to the chat; others show it on the
  dashboard.

**When the queue is full.** An answer is never lost: if the queue is full when you answer, it's
kept and goes back to the card as soon as there's room (checked whenever the queue moves, every
30 seconds, and after a restart). You're told so, and the Inbox lists it under **Answered, on
the way to the card** until it's there.

Code: `src/hq/inbox.ts` (questions), `src/hq/plans.ts` (plan blocks and edits, shared with
the dashboard), `ui/src/components/InboxPage.tsx`, `ui/src/components/PlanReview.tsx`.

API: `GET /api/inbox` (questions, review, finished, `count`), `POST /api/inbox/questions/:id`
(`{ answer, note? }`), `POST /api/inbox/questions/:id/dismiss`, `POST /api/tasks/:id/plan`
(`{ decision: "approve" | "revise", annotations: [{ blockId, quote, kind: "comment" | "delete" |
"replace", text? }], note?, version? }`). Cards take `planFirst: true` on create and edit.

## Approvals (Phase 4)

Agents now ask before they change anything on a web page. When the browser agent wants to
type into a field, submit a form or click a button, the card pauses (⏸ on the board) and a
bar appears at the top of every page: what it wants to do, a screenshot with the target
outlined, and **Approve**, **Approve for this card on this site** or **Deny** (with an
optional note the agent sees). Telegram gets the same request with buttons, and
`/approvals`, `/approve <code>` and `/deny <code>` work there too.
- Plain links are opened directly, like typing their address, so they never ask.
- No answer within 15 minutes (Team page → Approvals) counts as "no". The card's own
  time limit is paused while it waits.
- Team page → **Approvals**: Ask / Allow / Block for typing, submitting, clicking and
  searching (searching a site is allowed by default), and a record of every answer.
- Rules no setting changes:
  - Password, payment, bank, ID-number and one-time-code fields are never typed in, even
    if you approve. The agent tells you to enter those yourself.
  - Buy, pay, order, transfer, subscribe and delete-style buttons are marked HIGH RISK
    and always ask; "this card on this site" doesn't cover them.
  - Routines that may act always ask, even for actions set to Allow.
- Read-only runs never act at all.
- Vault notes no longer overwrite each other: a second note with the same name gets (2).

API: `GET /api/approvals` (pending, recent answers, settings), `POST /api/approvals/:id`
(`{ approve, scope?: "once" | "card", note? }`), `GET /api/approvals/:id/screenshot`,
`PUT /api/approvals/policy`.

## Routines (scheduled runs)

The **Routines** page runs requests on a schedule. Each run is a card on the board (⏱),
read-only unless the routine has **May act** turned on, and its result goes to one place:
the dashboard, Telegram, or a note in the vault's `HQ/routines` folder. A routine that may
act can type, submit and click on its own sites only, and every such action waits for
your approval (see Approvals).
- Schedules in plain words or cron: `weekdays at 7:30am`, `every 2 hours`, `hourly`,
  `every hour at :30`, `daily at 6pm`, `mondays at 9am`, `mon, wed and fri at 6pm`,
  `weekends at noon`, `monthly on the 1st at 9:00`, or five cron fields
  (`30 7 * * 1-5`). The form shows the next three times as you type.
- Times are in your browser's time zone (saved with the routine), and daylight saving is
  handled: a time that doesn't exist that day is skipped, and a repeated hour runs once.
  The server's default is `ROUTINE_TZ` (or the system's time zone).
- Guards: a routine never overlaps itself (if its last card is still queued or running,
  the run is skipped and the page says why); runs are at least `ROUTINE_MIN_MINUTES`
  apart (default 5); at most 50 routines. Runs missed while Mission Control was off or the
  PC was asleep are skipped, with a dashboard notice, unless the routine has
  **Catch up on a missed run**, which runs it once (not once per missed time).
- Read-only means the browser can open pages, scroll, go back and follow links, only on
  the routine's sites (or sites named in its request), and never types or submits.
  Routine runs never save notes or memories, whether they may act or not. Its findings stay on its card; the shared activity log only notes
  that it ran.
- **Run now** starts a run at once; **Show runs** lists recent runs with their results and
  any PDFs. Turning a routine off keeps it and its history.

API: `GET /api/routines`, `POST /api/routines` (`{ name, prompt, schedule, timezone?,
targetAgent?, deliverTo?, allowedSites?, enabled?, catchUp? }`), `PATCH /api/routines/:id`,
`DELETE /api/routines/:id`, `POST /api/routines/:id/run`, `GET /api/routines/:id/runs`,
`POST /api/routines/preview` (`{ schedule, timezone }` → label and next three times).

## Pictures

Attach pictures (PNG, JPEG, GIF, WebP, up to 10 MB, 6 per card) to a new card or the
Console box: pick them, drag them in, or paste a screenshot straight into the text box.
- A card with pictures and **Auto-route** goes to the **Vision** agent.
- If you pick another agent, Vision reads the pictures first and that agent gets its
  description. When Jarvis delegates to `@vision`, the pictures go along.
- Pictures are private, like your notes: they never go to a cloud model unless you tick
  *Private → cloud* for the Vision agent, and answers about them are marked 🔒.
- The Vision agent needs a model that can see. It defaults to `ollama/qwen3.5:latest`
  (set `OLLAMA_VISION_MODEL` to change it); `gemma4:12b` also fits a 16 GB card. A model
  that can't read pictures is refused with a message saying so.
- Pictures are stored in `data/uploads/`, named by their content hash.

API: `POST /api/uploads` with `{ "data": "<base64 or data: URL>" }` returns `{ id }`; pass
ids in a card's `images`. `GET /api/uploads/:id` returns the picture.

## Reading PDFs

Attach PDFs to a new card, the Console or a reply: pick or drop them (📑, up to 4 per card,
25 MB each). Leave the task box empty and it becomes "Summarize the attached PDF."
- The harness pulls the text out on your PC with pdf.js (run `npm install` once after
  pulling; it's a new dependency). Nothing in the file runs, fonts aren't loaded and
  nothing is fetched. Broken or password-protected files are refused at upload.
- Short PDFs go to the agent whole, with page markers. Long ones are read in parts by
  **Jarvis File** (its model, local only by default): each part gets notes on what helps
  with your request, with page numbers, and the agent answers from those notes. The
  output shows each part as it's read. At most 10 parts are read (`MAX_DOC_PARTS`), so
  very long documents may have their last pages skipped; the output says which.
  How much counts as short depends on `OLLAMA_NUM_CTX` (about 2.4 characters per token
  of context).
- Scanned PDFs have no text to read: they're flagged "⚠ scanned?". Attach screenshots of
  their pages as pictures and Vision reads them.
- PDF contents are private, like pictures and audio: they never go to a cloud model
  unless you allow it, and answers that used them are marked 🔒.
- Auto-routing now sends questions about attached PDFs and notes to File or Jarvis.

API: `POST /api/uploads` with `{ "data": "<base64 PDF>", "kind": "pdf", "name": "x.pdf" }`
returns `{ id, name, pages, scanned }`; pass ids in a card's `documents`.
`GET /api/uploads/:id/info` returns the name and page count.

## PDF reports

Ask for a PDF ("…as a PDF", "give me a report in pdf") and the agent writes the document
itself in Markdown; when it finishes, Mission Control prints it to a styled A4 PDF (title
header, sections, tables, pictures with captions, page numbers). The PDF appears on the
card (📄 on the board, open or ⬇ download in the drawer and Console). Any finished card
can also be turned into a PDF with **📄 Save as PDF**.
- Pictures: the agent may use your attached pictures, or image URLs it actually saw on a
  web page (the browser agent now sees each page's large pictures). Mission Control
  downloads each one with the browser's address checks (no private-network addresses
  unless `BROWSER_ALLOW_PRIVATE=true`), keeps only real PNG/JPEG/GIF/WebP files up to 8 MB,
  and embeds them. Links that don't lead to a real picture are left out, and the
  output says how many were skipped.
- Printing uses the browser sidecar (`BROWSER_CDP_URL`) in a throwaway profile with
  scripts off and every network request blocked, so a report can't load or run anything.
  Only headless Chrome can print, so point `BROWSER_CDP_URL` at the sidecar.
- Files are saved in `data/files/`.
- "File" is for your own notes; requests to write a document or PDF now route to Jarvis
  (or the browser agent when it needs the web).

API: `POST /api/tasks/:id/pdf` makes a PDF from a finished card's answer and returns
`{ name, url }`; `GET /api/files/:name` serves it (`?download=1` to download).

## Replying to cards

When a card finishes (Done, Review or Failed), a **Reply** box sits under its output, in the
card drawer and in the Console. Type an answer (Ctrl+Enter), optionally attach pictures or
audio, and the card runs again with the conversation so far:
- The agent gets the earlier turns as chat history (the last 12, up to 4,000 characters
  each) and your reply as the new message. The output keeps growing under
  `── You replied ──` headers, and cards show 💬 with the number of replies.
- **To** picks who answers: the same agent (default), Auto-route, or any agent. The browser
  agent also gets the original request, since it works from one instruction.
- Earlier answers that used private material (vault notes, memories, pictures, audio
  transcripts) stay private: if the reply runs on a cloud model, those turns are withheld,
  and your own words still go.
- You can't reply while a card is running; cancel it first. **Run again** re-runs the
  latest round.

API: `POST /api/tasks/:id/reply` with `{ "message": "…", "images": [], "audio": [],
"targetAgent": "same" }`. `GET /api/tasks/:id` returns the conversation as `thread`.

## Audio

Attach audio to a new card or the Console box: pick or drop a file (MP3, M4A, WAV, OGG,
WebM, FLAC: anything your browser can play), or press **🎙 Record** to use the microphone.
Up to 4 clips per card, 25 MB each after conversion (about 13 minutes).
- The dashboard converts every clip to 16 kHz mono WAV in the browser, so the PC needs
  no ffmpeg.
- Before routing, the **Transcriber** turns each clip into text. Long recordings are split
  into 28-second pieces, because Gemma 4 takes at most 30 s at a time. The transcript
  shows in the output and goes to the agent with your request (and to the router, so
  "summarise this voice memo" routes on what was said). You can leave the task box empty:
  it becomes "Listen to the attached audio and respond."
- **Whisper first.** Recordings (the Home mic and attached audio) are turned into text by
  the voice service's faster-whisper on the CPU, the same way the "Hey Jarvis" wake word
  does it, so the GPU stays free for the agents. If Whisper isn't available or fails, the
  Transcriber below is used instead. Set `TRANSCRIBE_WITH=model` to always use the Transcriber.
- The Transcriber defaults to `ollama/gemma4:12b` (set `OLLAMA_AUDIO_MODEL` to change it)
  and is **local only** out of the box. You can also point it at a local Whisper server
  (any OpenAI-style `/v1/audio/transcriptions`, such as faster-whisper-server) by adding it
  as a provider on the Team page.
- Audio and transcripts are private, like pictures: they never go to a cloud model unless
  you unlock the Transcriber and tick *Private → cloud*, and never while a spend cap is set
  (audio cost can't be counted in tokens). Answers that used them are marked 🔒.
- Clips are stored in `data/uploads/` as `.wav`, named by their content hash, and play
  back from the card.

API: `POST /api/uploads` with `{ "data": "<base64 WAV>", "kind": "audio" }` returns
`{ id, seconds }`; pass ids in a card's `audio`.

Browser safety:
- Every request the page makes (navigations, redirects, images, scripts) is checked; anything aimed at localhost, `*.local` or your private network (10.x, 172.16–31.x, 192.168.x, Tailscale 100.64.x) is blocked, so a web page can't steer the agent into your router, Proxmox or the harness.
- Page text is passed to the model as untrusted data, and the agent is told never to sign in, enter passwords, payment or personal details, buy or post.
- Chrome runs in its own container with no port published to your PC, at most `BROWSER_MAX_STEPS` actions per task (default 10).
- If Chrome isn't running, the browser agent says so and answers without it.

Behaviour kept on purpose:
- **Evals** (`source: "eval"`) get the bare prompts: no team context, no delegation, no real browsing, and they stay out of the hive, so scores stay comparable with your earlier results.
- **Voice** tasks get team context and memory but never delegate, so Jarvis still gives one short spoken answer.
- API clients that send no `targetAgent` still default to `planner`. Only the dashboard defaults to `auto`.

## Install / update

The code lives in GitHub (`Gamface/GAMFace-HQ`, folder `mission-control`). In WSL:

```bash
cd ~/sandcastle/ts-harness
git status                      # commit or stash any local edits first
git remote -v                   # does it point at GAMFace-HQ?
```

If it does, `git pull`. If not, update it from a clone (your `.env` and `data/` stay as
they are):

```bash
git clone https://github.com/Gamface/GAMFace-HQ.git ~/GAMFace-HQ 2>/dev/null || git -C ~/GAMFace-HQ pull
rsync -a --exclude .env --exclude data --exclude node_modules --exclude .git \
  ~/GAMFace-HQ/mission-control/ ~/sandcastle/ts-harness/
```

Then restart. The containers run `npm install` themselves, so new packages (pdf.js)
arrive on their own:

```bash
cd ~/sandcastle/ts-harness
docker compose pull browser               # newer headless Chrome
docker compose up -d --build --force-recreate   # --build: the video and voice services (first time ~2 GB)
docker compose exec harness npm test      # optional: about 135 tests
docker compose exec voice python -m unittest test_timing   # optional: the voice service's timing
```

Without Docker: `npm install`, then `npm start` (and `npm install && npx vite` in `ui/`).

`.env` settings worth adding (all optional; see `.env.example`): `PROFILE_SECRET` before
you save any sign-ins, `ROUTINE_TZ=America/New_York`, `TELEGRAM_BOT_TOKEN` and
`TELEGRAM_ALLOWED_CHAT_IDS` (approvals and hand-offs on your phone), `OBSIDIAN_VAULT` with
the vault line in `docker-compose.yml`.

## New API

| Method | Path | |
|---|---|---|
| POST | `/api/agent/run` | `targetAgent` now also accepts `"auto"` |
| GET | `/api/agents` | the team |
| GET | `/api/hive?limit=100` | shared activity log |
| GET / POST | `/api/memories` | list / add `{text, pinned}` |
| POST | `/api/memories/:id/pin\|unpin\|delete`, `/api/memories/maintain` | |

New stream statuses: `routing`, `delegating`. New task fields: `routedBy`, `delegatedTo`.
New task source: `telegram`.

## Preflight

```bash
docker compose exec harness npm run preflight
```

It checks, in order: Ollama is reachable, both models are installed, generation
speed and first-token time, whether the prompt cache is being reused, how much of
the model sits in VRAM, the routing model, a real task through the harness queue,
a memory write and read-back, and (if `VOICE_TTS_URL` and `VOICE_STT_URL` are
set) a voice round trip that speaks a phrase and transcribes it back. It ends with:

```
Latency budget: hear 0.8s · think 2.1s (first token 0.4s, 38 tok/s) · speak 0.6s  =  3.5s per spoken turn
```

Every check prints a fix when it warns or fails (for example `ollama pull qwen3:4b`,
or "part runs on CPU: lower OLLAMA_NUM_CTX"). Exit code 1 if anything fails.

## Tests

```bash
npm test        # HQ unit tests (30), no Ollama needed
npm run eval    # your existing eval suite, unchanged
```
