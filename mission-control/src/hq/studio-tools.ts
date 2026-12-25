import type { ChatMessage, JsonChat } from "./ollama";
import type { LocalToolServer } from "./tools";

// The music studio as tools for Jarvis: find a track in the shared Music folder, add it to the
// library, write lyrics, sing them over an instrumental, make a new song, and check on jobs.
// They run in the harness (only it can reach the studio). Adding a track and starting a job
// change things, so each asks the user first like any other such tool.

export interface StudioSong {
  id: string;
  title: string;
  status?: string;
  duration?: number;
  bpm?: number;
  key?: string;
  source?: string;
  lyrics?: string;
  prompt?: string;
}

export type StudioFetch = (path: string, init?: { method?: string; body?: unknown }) => Promise<unknown>;

interface PictureOut {
  file?: string;
  path?: string;
  name?: string;
  width?: number;
  height?: number;
  preview?: string;
  gridStep?: number | null;
}

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|tiff?|psd|svg|pdf)$/i;

/** Sections to write for a song this long: enough words to fill it, not so many they're rushed. */
export function lyricShape(seconds: number): string {
  if (seconds <= 75) return "[Verse] (4 lines), [Chorus] (4 lines)";
  if (seconds <= 150) return "[Verse] (6 lines), [Chorus] (4 lines), [Verse] (6 lines), [Chorus] (4 lines)";
  if (seconds <= 240) return "[Intro] (2 lines), [Verse] (8 lines), [Chorus] (4 lines), [Verse] (8 lines), [Chorus] (4 lines), [Bridge] (4 lines), [Chorus] (4 lines)";
  return "[Intro] (2 lines), [Verse] (8 lines), [Pre-Chorus] (2 lines), [Chorus] (4 lines), [Verse] (8 lines), [Pre-Chorus] (2 lines), [Chorus] (4 lines), [Bridge] (4 lines), [Chorus] (4 lines), [Outro] (2 lines)";
}

export const LYRICS_SYSTEM =
  "You are a songwriter. Write original song lyrics for the brief, ready to be sung by an AI singer (ACE-Step).\n" +
  "Rules:\n" +
  "- Put each section's tag on its own line in square brackets ([Verse], [Chorus], [Bridge], ...), then its lines.\n" +
  "- Lines short enough to sing on the beat at the given tempo; a chorus that repeats a hook.\n" +
  "- Original words only: never copy or closely imitate the lyrics of an existing song.\n" +
  "- Match the style and theme; nothing hateful, sexual or about real private people.\n" +
  'Reply with JSON only: {"lyrics": "<the lyrics, with \\n between lines>"}';

/** Lyrics in ACE-Step's format: section tags on their own lines, nothing else around them. */
export function cleanLyrics(text: string): string {
  return text
    .replace(/\r/g, "")
    .replace(/^```[a-z]*\n?|```$/gim, "")
    .split("\n")
    .map((l) => l.trim().replace(/^\*\*?(\[[^\]]+\])\*\*?$/, "$1").replace(/^\(([A-Za-z -]+)\)$/, "[$1]"))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 4000);
}

export async function writeLyrics(
  chat: JsonChat,
  brief: { theme: string; style?: string; title?: string; seconds?: number; bpm?: number; key?: string; language?: string },
): Promise<string> {
  const seconds = brief.seconds && brief.seconds > 0 ? brief.seconds : 120;
  const messages: ChatMessage[] = [
    { role: "system", content: LYRICS_SYSTEM },
    {
      role: "user",
      content:
        [
          `Theme: ${brief.theme || "whatever fits the title and style"}`,
          brief.title ? `Song title: ${brief.title}` : "",
          brief.style ? `Style: ${brief.style}` : "",
          `Length: ${Math.round(seconds)} seconds${brief.bpm ? ` at ${brief.bpm} BPM` : ""}${brief.key ? ` in ${brief.key}` : ""}`,
          `Language: ${brief.language && brief.language !== "en" ? brief.language : "English"}`,
          `Sections: ${lyricShape(seconds)}`,
        ]
          .filter(Boolean)
          .join("\n") + "\n\nWrite the lyrics now.",
    },
  ];
  const out = (await chat("planner", messages)) as { lyrics?: unknown };
  const lyrics = cleanLyrics(typeof out.lyrics === "string" ? out.lyrics : "");
  if (lyrics.split("\n").filter((l) => l && !l.startsWith("[")).length < 2) throw new Error("The lyric writer didn't return any lyrics; try again");
  return lyrics;
}

const norm = (s: string) => s.toLowerCase().replace(/\.[a-z0-9]{2,4}$/, "").replace(/[^a-z0-9]+/g, " ").trim();

/** A library song from an id or (part of) its title. Throws with the choices when it's unclear. */
export function pickSong(songs: StudioSong[], ref: string): StudioSong {
  const want = String(ref ?? "").trim();
  if (!want) throw new Error("Say which song (its title or id). Songs in the studio: " + listTitles(songs));
  const byId = songs.find((s) => s.id === want);
  if (byId) return byId;
  const w = norm(want);
  const exact = songs.filter((s) => norm(s.title) === w);
  if (exact.length) return exact.sort((a, b) => b.id.localeCompare(a.id))[0];
  const words = w.split(" ").filter((x) => x.length > 1);
  const hits = songs.filter((s) => {
    const t = norm(s.title);
    return t.includes(w) || (words.length > 0 && words.every((x) => t.includes(x)));
  });
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`More than one song matches "${want}": ${listTitles(hits)}. Say which one (title or id).`);
  throw new Error(`No song called "${want}" in the studio. Songs there: ${listTitles(songs)}. To add a file from the Music folder, use studio.find_music, then studio.import_song.`);
}

const listTitles = (songs: StudioSong[]) => (songs.length ? songs.slice(0, 15).map((s) => `"${s.title}" (${s.id})`).join(", ") : "none yet");

const str = (v: unknown, max = 4000) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);

function describe(s: StudioSong): string {
  const bits = [
    s.status ? `status ${s.status === "ready" ? "ready (split into stems)" : s.status}` : "",
    s.duration ? `${Math.round(s.duration)} s` : "",
    s.bpm ? `${s.bpm} BPM` : "",
    s.key ?? "",
    s.lyrics ? "has lyrics" : "no lyrics",
    s.source ? `from ${s.source}` : "",
  ].filter(Boolean);
  return `- "${s.title}" (id ${s.id}): ${bits.join(", ")}`;
}

export function studioTools(opts: {
  studio: StudioFetch;
  chat: JsonChat;
  /** A picture saved on a card (by name), so Jarvis can work on pictures the picture tool made */
  cardFile?: (name: string) => Buffer | null;
  /** How long a picture job (upscale, repaint) is waited for before Jarvis answers */
  jobWaitMs?: number;
  /** Jarvis Vision looking at a picture (JPEG, base64) to answer a question about it */
  look?: (jpeg: string, question: string) => Promise<string>;
}): LocalToolServer {
  const { studio, chat } = opts;
  const jobWait = opts.jobWaitMs ?? 8 * 60_000;
  /** The studio path of a picture named by its studio path, a card file, a PC path or part of its name. */
  const pictureRef = async (ref: unknown): Promise<string> => {
    const want = str(ref, 1000);
    if (!want) throw new Error("Say which picture (list them with studio.list_pictures)");
    if (/^(pictures|outputs)\//.test(want)) return want;
    const card = opts.cardFile && IMAGE_EXT.test(want) && !/[\\/]/.test(want) ? opts.cardFile(want) : null;
    if (card) {
      // Already copied to the Studio when the picture tool made it (the studio names it like this)
      const stem = want.replace(/\.[a-z0-9]+$/i, "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "");
      const ext = (/\.[a-z0-9]+$/i.exec(want)?.[0] ?? "").toLowerCase();
      const copied = (((await studio("/pictures")) as { pictures?: PictureOut[] }).pictures ?? []).find((p) => p.path === `pictures/${stem}${ext}`);
      if (copied) return copied.path!;
      const added = (await studio("/pictures", { method: "POST", body: { filename: want, data: card.toString("base64") } })) as PictureOut;
      return added.path!;
    }
    if (/[\\/]/.test(want) && IMAGE_EXT.test(want)) {
      const added = (await studio("/pictures/import", { method: "POST", body: { path: want } })) as PictureOut;
      return added.path!;
    }
    const all = ((await studio("/pictures")) as { pictures?: PictureOut[] }).pictures ?? [];
    const w = norm(want);
    const hits = all.filter((p) => norm(p.name ?? "").includes(w) || norm(p.path ?? "").includes(w));
    if (hits.length >= 1) return hits[0].path!; // newest first
    throw new Error(`No picture "${want}" in the studio. Add it with studio.add_picture (a path on the PC or a picture on this card), or list them with studio.list_pictures.`);
  };
  const shown = (out: PictureOut, what: string) => ({
    text: `${what}: ${out.file ?? out.path} (${out.width}x${out.height}). It's shown on the card and saved in the Studio's pictures.`,
    ...(out.preview ? { media: [{ mimeType: "image/jpeg" as const, data: out.preview }] } : {}),
  });
  const waitJob = async (id: string) => {
    type Job = { id: string; title: string; status: string; progress?: string; error?: string; result?: { message?: string; picture?: string } };
    const until = Date.now() + jobWait;
    for (;;) {
      const j = (await studio(`/jobs/${id}`)) as Job;
      if (j.status === "done") {
        const pic = j.result?.picture;
        const thumb = pic ? ((await studio(`/pictures/thumb?path=${encodeURIComponent(pic)}`)) as PictureOut) : null;
        return thumb ? shown({ ...thumb, file: pic }, j.result?.message ?? "Done") : { text: j.result?.message ?? "Done" };
      }
      if (j.status === "failed" || j.status === "cancelled") return { text: `${j.title} ${j.status}: ${j.error ?? ""}`, isError: true };
      if (Date.now() > until) return { text: `${j.title} is still ${j.status}${j.progress ? ` (${j.progress})` : ""}: job ${j.id}. It lands on the Studio page when done; check with studio.job_status.` };
      await new Promise((r) => setTimeout(r, 2000));
    }
  };
  const box = { type: "array", items: { type: "number" }, description: "[x0, y0, x1, y1] in pixels" };
  const songs = async () => ((await studio("/songs")) as { songs?: StudioSong[] }).songs ?? [];
  const startJob = async (body: Record<string, unknown>) => (await studio("/jobs", { method: "POST", body })) as { id: string; title: string };
  const lyricsFor = async (song: StudioSong | null, a: Record<string, unknown>) =>
    writeLyrics(chat, {
      theme: str(a.theme, 600) || (song ? `a song called "${song.title.replace(/[-_]+/g, " ")}"` : ""),
      style: str(a.style, 300) || song?.prompt,
      title: song?.title.replace(/[-_]+/g, " "),
      seconds: song?.duration ?? num(a.seconds),
      bpm: song?.bpm ?? num(a.bpm),
      key: song?.key ?? str(a.key, 20),
      language: str(a.language, 8) || "en",
    });

  return {
    name: "studio",
    description:
      "Mission Control's studio: find tracks in the user's Music folder, add them, write lyrics, sing lyrics over an instrumental, make songs (ACE-Step); and work on pictures: text on artwork, SVG designs, upscale 4x, repaint parts, finishing (contrast, colour, sharpen, vignette), composite, convert",
    notes:
      "To put lyrics on a track the user names (a file path like C:\\Users\\...\\Song.mp3, or a title): studio.list_songs to see if it's already in the studio; if not, studio.find_music then studio.import_song with the path; then studio.add_vocals with that song " +
      "(it writes lyrics from the theme when you don't pass any). Songs and vocals take a few minutes on the graphics card: the tools start the job and the result appears on the Studio page; studio.job_status checks on it, and studio.retry_job runs a failed one again with the same prompt and lyrics. " +
      "For a story, cartoon or video with characters: write the script yourself, then studio.make_character_video. Say plainly that the characters keep one pose. " +
      "You can write lyrics yourself with studio.write_lyrics. Never say you can't write lyrics or reach the file: use these tools. " +
      "PICTURES: name a picture by its studio path (pictures/... or outputs/...), a picture's file name on this card, or a path on the PC. Picture tools never change the original: each makes a new file. " +
      "To fix part of a picture: studio.preview_picture with a question (Jarvis Vision looks at the grid and answers, e.g. with the pixel box around a thing), then studio.edit_picture with boxes in those pixels. " +
      "CLIPS FROM OTHER APPS (InstaDoodle whiteboard videos, ToonBee cartoons, phone videos): the user exports them to Downloads; studio.find_clips (recent_hours: 24 for what they just made), studio.add_clips into a media folder, then studio.make_video. You can't drive those apps themselves. " +
        "For print covers under 300 dpi, studio.upscale_picture. For a title on artwork use studio.picture_text (real, sharp text) rather than asking the picture model to draw letters.",
    timeoutMs: 10 * 60_000,
    tools: [
      {
        name: "list_songs",
        description: "The songs in the studio library: title, id, length, tempo, key, whether they have lyrics and stems",
        inputSchema: { type: "object", properties: {} },
        readOnly: true,
        run: async () => {
          const all = await songs();
          return { text: all.length ? all.map(describe).join("\n") : "The studio library is empty." };
        },
      },
      {
        name: "find_music",
        description: "Searches the user's shared Music folder on the PC for audio files (by words in the file name)",
        inputSchema: { type: "object", properties: { query: { type: "string", description: "words from the file name; empty lists everything" } } },
        readOnly: true,
        run: async (a) => {
          // A whole path works too: search by its file name
          const q = str(a.query, 300).replace(/^.*[\\/]/, "").replace(/\.[a-z0-9]{2,4}$/i, "");
          const out = (await studio(`/import?q=${encodeURIComponent(q)}`)) as { files?: { path: string; sizeMB: number }[]; error?: string };
          if (out.error) return { text: out.error, isError: true };
          const files = out.files ?? [];
          return { text: files.length ? files.slice(0, 40).map((f) => `- ${f.path} (${f.sizeMB} MB)`).join("\n") : `No audio files matching "${q}" in the Music folder.` };
        },
      },
      {
        name: "import_song",
        description: "Adds an audio file from the user's Music folder to the studio library. It isn't split into stems unless split is true (adding vocals doesn't need stems)",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "the file's path as the user wrote it (C:\\Users\\...\\Song.mp3) or as studio.find_music listed it" },
            title: { type: "string", description: "a title; defaults to the file name" },
            split: { type: "boolean", description: "split into stems afterwards, for the mixer, practice tracks, karaoke or sheet music (default false)" },
          },
          required: ["path"],
        },
        readOnly: false,
        annotations: { destructiveHint: false },
        run: async (a) => {
          const meta = (await studio("/songs/import", { method: "POST", body: { path: str(a.path, 1000), title: str(a.title, 120), split: a.split === true } })) as StudioSong & { importedFrom?: string };
          return { text: `Added "${meta.title}" (id ${meta.id}, ${Math.round(meta.duration ?? 0)} s) to the studio from ${meta.importedFrom}.${a.split === true ? " It's being split into stems." : ""}` };
        },
      },
      {
        name: "write_lyrics",
        description: "Writes original lyrics (with [Verse]/[Chorus] tags) for a theme, sized to a studio song's length and tempo",
        inputSchema: {
          type: "object",
          properties: {
            theme: { type: "string", description: "what the song is about" },
            song: { type: "string", description: "a studio song's title or id, to fit its length and tempo (optional)" },
            style: { type: "string", description: "genre and delivery, e.g. 'trap, male rapper, hype'" },
            language: { type: "string", description: "language code, default en" },
          },
          required: ["theme"],
        },
        readOnly: true,
        run: async (a) => {
          const song = str(a.song) ? pickSong(await songs(), str(a.song)) : null;
          return { text: await lyricsFor(song, a) };
        },
      },
      {
        name: "add_vocals",
        description: "Sings lyrics over an instrumental in the studio and saves the finished song (ACE-Step on the graphics card, a few minutes). Writes the lyrics from the theme when none are given.",
        inputSchema: {
          type: "object",
          properties: {
            song: { type: "string", description: "the instrumental's title or id in the studio" },
            lyrics: { type: "string", description: "lyrics with [Verse]/[Chorus] tags; leave out to have them written" },
            theme: { type: "string", description: "what the lyrics should be about (when writing them)" },
            style: { type: "string", description: "voice and delivery, e.g. 'female soul singer' or 'male rapper, aggressive'" },
            strength: { type: "number", description: "0.3-0.8: how freely ACE-Step reworks the track around the vocals (default 0.55)" },
            language: { type: "string", description: "language code, default en" },
            then_videos: { type: "boolean", description: "when the song is done, also make a music video and Shorts from it (default false)" },
            over_original: { type: "boolean", description: "only when the user insists the music stays exactly theirs: the vocals are split out of ACE-Step's take and laid over the original (rougher voice, can drift off the beat). Default false: ACE-Step's whole take" },
          },
          required: ["song"],
        },
        readOnly: false,
        annotations: { destructiveHint: false },
        run: async (a) => {
          const song = pickSong(await songs(), str(a.song));
          const lyrics = str(a.lyrics) ? str(a.lyrics) : await lyricsFor(song, a);
          const job = await startJob({
            type: "vocals",
            song: song.id,
            lyrics,
            prompt: str(a.style, 300),
            ...(num(a.strength) !== undefined ? { strength: num(a.strength) } : {}),
            language: str(a.language, 8) || "en",
            ...(a.over_original === true ? { over_original: true } : {}),
            ...(a.then_videos === true ? { then_videos: true } : {}),
          });
          return { text: `Started "${job.title}" (job ${job.id}). It takes a few minutes; the finished song appears on the Studio page and in the library as "${song.title} (vocals)".\n\nLyrics used:\n${lyrics}` };
        },
      },
      {
        name: "make_song",
        description: "Makes a new song from a description (ACE-Step on the graphics card, a few minutes), with lyrics or instrumental",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "style, instruments, mood, voice" },
            title: { type: "string" },
            lyrics: { type: "string", description: "lyrics with [Verse]/[Chorus] tags; '[Instrumental]' for none" },
            theme: { type: "string", description: "what to write lyrics about, when no lyrics are given" },
            seconds: { type: "number", description: "length, 10-600 (default 120)" },
            bpm: { type: "number" },
            key: { type: "string", description: "e.g. 'A minor'" },
            language: { type: "string" },
          },
          required: ["prompt"],
        },
        readOnly: false,
        annotations: { destructiveHint: false },
        run: async (a) => {
          const seconds = Math.max(10, Math.min(600, num(a.seconds) ?? 120));
          const lyrics = str(a.lyrics) || (str(a.theme) ? await writeLyrics(chat, { theme: str(a.theme, 600), style: str(a.prompt, 300), title: str(a.title, 120), seconds, bpm: num(a.bpm), key: str(a.key, 20), language: str(a.language, 8) }) : "");
          const job = await startJob({
            type: "song",
            prompt: str(a.prompt, 500),
            title: str(a.title, 120),
            lyrics,
            seconds,
            ...(num(a.bpm) ? { bpm: Math.round(num(a.bpm)!) } : {}),
            ...(str(a.key, 20) ? { key: str(a.key, 20) } : {}),
            language: str(a.language, 8) || "en",
          });
          return { text: `Started "${job.title}" (job ${job.id}); it appears on the Studio page in a few minutes.${lyrics ? `\n\nLyrics:\n${lyrics}` : " (instrumental)"}` };
        },
      },
      {
        name: "make_character_video",
        description: "Makes a narrated story or cartoon video with the same characters in every scene (each drawn once and placed in the scenes; they keep one pose). Takes several minutes on the graphics card.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            characters: {
              type: "array",
              description: "1 to 8 characters",
              items: { type: "object", properties: { name: { type: "string" }, look: { type: "string", description: "age, build, face, hair, clothes and shoes in one sentence" } }, required: ["name", "look"] },
            },
            script: {
              type: "string",
              description: "what the narrator says, one paragraph per scene with a blank line between. Start each paragraph with who is in it (up to 3 names) and where, in square brackets: [Bea, Max | a sunny garden]. That line isn't spoken; use [none | the place] for a scene with nobody in it.",
            },
            style: { type: "string", enum: ["3d cartoon", "anime", "watercolor storybook", "comic", "claymation", "cinematic", "flat", "pencil sketch"], description: "default 3d cartoon" },
            aspect: { type: "string", enum: ["16:9", "9:16", "1:1"], description: "9:16 for TikTok, Reels and Shorts" },
          },
          required: ["title", "characters", "script"],
        },
        readOnly: false,
        annotations: { destructiveHint: false },
        run: async (a) => {
          const characters = (Array.isArray(a.characters) ? a.characters : []).map((c) => ({ name: str((c as { name?: unknown })?.name, 40), look: str((c as { look?: unknown })?.look, 400) }));
          if (!characters.length || characters.some((c) => !c.name || !c.look)) return { text: "Give each character a name and a look", isError: true };
          const job = await startJob({ type: "explainer", title: str(a.title, 80), script: str(a.script, 20_000), characters, style: str(a.style, 40) || "3d cartoon", aspect: str(a.aspect, 5) || "16:9", voice: "af_heart" });
          return { text: `Started "${job.title}" (job ${job.id}) with ${characters.map((c) => c.name).join(", ")}. Each new picture takes a minute or two; the video lands on the Studio page when it's done. The characters keep one pose: they don't walk or move their lips.` };
        },
      },
      {
        name: "job_status",
        description: "How studio jobs are going (the latest ones, or one by id)",
        inputSchema: { type: "object", properties: { job: { type: "string", description: "a job id (optional)" } } },
        readOnly: true,
        run: async (a) => {
          type Job = { id: string; title: string; status: string; progress?: string; error?: string; result?: { message?: string } };
          const id = str(a.job, 20);
          const list: Job[] = /^[a-f0-9]{12}$/.test(id) ? [(await studio(`/jobs/${id}`)) as Job] : (((await studio("/jobs")) as { jobs?: Job[] }).jobs ?? []).slice(0, 6);
          if (!list.length) return { text: "No studio jobs yet." };
          return { text: list.map((j) => `- ${j.title} (job ${j.id}): ${j.status}${j.progress ? `, ${j.progress}` : ""}${j.error ? ` — ${j.error}` : ""}${j.result?.message ? ` — ${j.result.message}` : ""}`).join("\n") };
        },
      },
      {
        name: "find_clips",
        description: "Finds video clips (and photos) in the user's shared Downloads, Pictures and Music folders, e.g. cartoons and whiteboard videos exported from InstaDoodle or ToonBee. recent_hours lists what was saved lately, newest first",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "words from the file name (optional)" },
            recent_hours: { type: "number", description: "only files saved in the last N hours, newest first (e.g. 24)" },
            photos: { type: "boolean", description: "include photos too (default: videos only)" },
          },
        },
        readOnly: true,
        run: async (a) => {
          type Clip = { path: string; folder: string; sizeMB: number; modified: number };
          const hours = num(a.recent_hours) ?? 0;
          const out = (await studio(`/shared?kind=${a.photos ? "clips" : "video"}&q=${encodeURIComponent(str(a.query, 200))}&recent=${hours}`)) as { files?: Clip[]; error?: string };
          if (out.error) return { text: out.error, isError: true };
          const files = out.files ?? [];
          if (!files.length) return { text: `No ${a.photos ? "clips or photos" : "video clips"}${hours ? ` saved in the last ${hours} hours` : ""}${str(a.query) ? ` matching "${str(a.query)}"` : ""} in the shared folders. Export the video from InstaDoodle or ToonBee to Downloads first.` };
          return { text: files.slice(0, 40).map((f) => `- ${f.folder}: ${f.path} (${f.sizeMB} MB, ${new Date(f.modified).toLocaleString()})`).join("\n") };
        },
      },
      {
        name: "add_clips",
        description: "Copies clips or photos from the shared PC folders into a studio media folder, ready for make_video. Name the files (as find_clips listed them) or pass recent_hours to take everything saved lately",
        inputSchema: {
          type: "object",
          properties: {
            paths: { type: "array", items: { type: "string" }, description: "files as find_clips listed them, or PC paths" },
            recent_hours: { type: "number", description: "instead of paths: every video saved in the last N hours" },
            folder: { type: "string", description: "the media folder to put them in, e.g. cartoons (default my-clips)" },
          },
        },
        readOnly: false,
        annotations: { destructiveHint: false },
        run: async (a) => {
          const folder = str(a.folder, 40) || "my-clips";
          let paths = Array.isArray(a.paths) ? a.paths.map((p) => str(p, 1000)).filter(Boolean) : [];
          const hours = num(a.recent_hours) ?? 0;
          if (!paths.length && hours > 0) {
            const out = (await studio(`/shared?kind=video&recent=${hours}`)) as { files?: { path: string; folder: string }[]; error?: string };
            if (out.error) return { text: out.error, isError: true };
            paths = (out.files ?? []).map((f) => f.path);
          }
          if (!paths.length) return { text: hours ? `No videos were saved in the shared folders in the last ${hours} hours.` : "Say which clips (studio.find_clips lists them) or pass recent_hours", isError: true };
          const added: string[] = [];
          const failed: string[] = [];
          for (const path of paths.slice(0, 30)) {
            try {
              const r = (await studio("/media/import", { method: "POST", body: { path, folder } })) as { folder: string; name: string; already?: boolean };
              added.push(`${r.name}${r.already ? " (already there)" : ""}`);
            } catch (e) {
              failed.push(`${path}: ${e instanceof Error ? e.message : String(e)}`);
            }
          }
          const text = [added.length ? `In media folder "${folder}": ${added.join(", ")}.` : "", failed.length ? `Couldn't add: ${failed.join("; ")}` : "", added.length ? "Next: studio.make_video with clips=" + folder + "." : ""].filter(Boolean).join("\n");
          return { text, isError: !added.length };
        },
      },
      {
        name: "make_video",
        description:
          "Makes a video from a media folder of clips (e.g. InstaDoodle or ToonBee exports added with add_clips): beat_edit (clips cut to a song's beat), themed_video (your clips plus AI pictures to a song, with a theme), narrated (a voiceover script over your clips, optional music), captions (subtitles on one clip), shorts (vertical/square cut-downs of one clip or a song)",
        inputSchema: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["beat_edit", "themed_video", "narrated", "captions", "shorts"] },
            clips: { type: "string", description: "the media folder (from add_clips) for beat_edit, themed_video, narrated" },
            video: { type: "string", description: "one clip, as folder/file name, for captions and shorts" },
            song: { type: "string", description: "a studio song's title or id: the music (needed for beat_edit and themed_video; optional for narrated)" },
            script: { type: "string", description: "narrated: the voiceover, one paragraph per scene" },
            theme: { type: "string", description: "themed_video: what it's about" },
            title: { type: "string" },
            aspect: { type: "string", enum: ["16:9", "9:16", "1:1"], description: "default 16:9" },
          },
          required: ["kind"],
        },
        readOnly: false,
        annotations: { destructiveHint: false },
        run: async (a) => {
          const kind = str(a.kind, 20);
          const clips = str(a.clips, 60).replace(/^media\//, "");
          const video = str(a.video, 200).replace(/^media\//, "");
          const songRef = str(a.song, 200);
          const song = songRef ? pickSong(await songs(), songRef) : null;
          const base = { type: kind, title: str(a.title, 120) || undefined, aspect: str(a.aspect, 8) || "16:9" };
          let body: Record<string, unknown>;
          if (kind === "beat_edit") body = { ...base, media: clips && `media/${clips}`, song: song?.id, pace: "medium" };
          else if (kind === "themed_video") body = { ...base, song: song?.id, theme: str(a.theme, 400) || undefined, sources: clips ? ["media", "ai"] : ["ai"], media: clips ? `media/${clips}` : undefined };
          else if (kind === "narrated") body = { ...base, script: str(a.script, 8000), media: clips ? `media/${clips}` : undefined, music: song?.id, title: base.title ?? "Narrated video" };
          else if (kind === "captions") body = { type: kind, video: video && `media/${video}`, burn: true };
          else if (kind === "shorts") body = { type: kind, source: video ? `media/${video}` : undefined, song: video ? undefined : song?.id, title: base.title };
          else return { text: "kind is beat_edit, themed_video, narrated, captions or shorts", isError: true };
          const job = await startJob(body);
          return { text: `Started ${job.title} (job ${job.id}). Videos take a few minutes; it lands on the Studio page (Videos). Check with studio.job_status.` };
        },
      },
      {
        name: "retry_job",
        description: "Runs a failed or cancelled studio job again with the same settings (prompt, lyrics, song). Pass prompt or lyrics to change them for the retry. Fix what made it fail first (e.g. ComfyUI not running).",
        inputSchema: {
          type: "object",
          properties: {
            job: { type: "string", description: "the failed job's id (from studio.job_status)" },
            prompt: { type: "string", description: "a new prompt/style (optional)" },
            lyrics: { type: "string", description: "new lyrics (optional)" },
          },
          required: ["job"],
        },
        readOnly: false,
        run: async (a) => {
          const id = str(a.job, 20);
          if (!/^[a-f0-9]{12}$/.test(id)) return { text: "Give the failed job's id (studio.job_status lists them)", isError: true };
          const changes: Record<string, string> = {};
          if (str(a.prompt, 600)) changes.prompt = str(a.prompt, 600);
          if (str(a.lyrics, 4000)) changes.lyrics = str(a.lyrics, 4000);
          const job = (await studio(`/jobs/${id}/retry`, { method: "POST", body: changes })) as { id: string; title: string };
          return { text: `Started again: ${job.title} (job ${job.id}). It lands on the Studio page when done; check with studio.job_status.` };
        },
      },
      {
        name: "list_pictures",
        description: "The pictures in the studio (added ones and what the picture tools made), newest first",
        inputSchema: { type: "object", properties: { query: { type: "string", description: "words from the name (optional)" } } },
        readOnly: true,
        run: async (a) => {
          const all = ((await studio("/pictures")) as { pictures?: PictureOut[] }).pictures ?? [];
          const w = norm(str(a.query, 200));
          const hits = w ? all.filter((p) => norm(p.path ?? "").includes(w)) : all;
          return { text: hits.length ? hits.slice(0, 40).map((p) => `- ${p.path} (${p.width}x${p.height})`).join("\n") : "No pictures in the studio yet." };
        },
      },
      {
        name: "find_pictures",
        description: "Searches the user's shared Pictures, Downloads and Music folders on the PC for pictures (by words in the file name)",
        inputSchema: { type: "object", properties: { query: { type: "string" } } },
        readOnly: true,
        run: async (a) => {
          const q = str(a.query, 300).replace(/^.*[\\/]/, "").replace(IMAGE_EXT, "");
          const out = (await studio(`/shared?kind=pictures&q=${encodeURIComponent(q)}`)) as { files?: { folder: string; path: string; sizeMB: number }[]; error?: string };
          if (out.error) return { text: out.error, isError: true };
          const files = out.files ?? [];
          return { text: files.length ? files.slice(0, 40).map((f) => `- ${f.folder}: ${f.path} (${f.sizeMB} MB)`).join("\n") : `No pictures matching "${q}" in the shared folders.` };
        },
      },
      {
        name: "add_picture",
        description: "Adds a picture to the studio: from a path on the PC (shared Pictures/Downloads folder) or a picture saved on this card",
        inputSchema: { type: "object", properties: { picture: { type: "string", description: "C:\\Users\\...\\x.png, a find_pictures path, or a card file name" } }, required: ["picture"] },
        readOnly: true,
        run: async (a) => {
          const path = await pictureRef(a.picture);
          const thumb = (await studio(`/pictures/thumb?path=${encodeURIComponent(path)}`)) as PictureOut;
          return shown({ ...thumb, file: path }, "Added");
        },
      },
      {
        name: "picture_text",
        description: "Puts real, sharp text on a picture (Inkscape): a title and an optional subtitle or credit, e.g. a cover title or a thumbnail caption",
        inputSchema: {
          type: "object",
          properties: {
            picture: { type: "string" },
            title: { type: "string", description: "the main text (\\n for a second line)" },
            subtitle: { type: "string" },
            position: { type: "string", enum: ["top", "center", "bottom", "top-left", "top-right", "bottom-left", "bottom-right"] },
            color: { type: "string", description: "#rrggbb, default white" },
            size: { type: "number", description: "title size in pixels (default: fits the picture)" },
          },
          required: ["picture", "title"],
        },
        readOnly: true,
        run: async (a) => {
          const picture = await pictureRef(a.picture);
          const out = (await studio("/pictures/text", { method: "POST", body: { picture, title: str(a.title, 200), subtitle: str(a.subtitle, 200), position: str(a.position, 20) || "bottom", color: str(a.color, 7) || "#ffffff", size: num(a.size) ?? 0 } })) as PictureOut;
          return shown(out, "Made");
        },
      },
      {
        name: "svg_design",
        description: "Renders a design you write as SVG (title cards, posters, cover layouts, logos, lower thirds) to PNG or PDF. Self-contained SVG only: no links to files or the web",
        inputSchema: {
          type: "object",
          properties: {
            svg: { type: "string", description: "a complete <svg> with width, height and viewBox" },
            title: { type: "string" },
            format: { type: "string", enum: ["png", "pdf"] },
            width: { type: "number", description: "PNG width in pixels (optional)" },
          },
          required: ["svg"],
        },
        readOnly: true,
        run: async (a) => {
          const out = (await studio("/pictures/svg", { method: "POST", body: { svg: str(a.svg, 2_000_000), title: str(a.title, 80) || "design", format: str(a.format, 4) || "png", width: num(a.width) ?? 0 } })) as PictureOut;
          return out.preview ? shown(out, "Rendered") : { text: `Rendered ${out.file} (PDF), with its SVG next to it.` };
        },
      },
      {
        name: "preview_picture",
        description: "Shows a picture on the card with a labelled pixel grid (and edit boxes in red, keep boxes in green) to plan an edit, or a numbered contact sheet of several pictures",
        inputSchema: {
          type: "object",
          properties: {
            pictures: { type: "array", items: { type: "string" }, description: "one picture (grid) or several (contact sheet)" },
            boxes: { type: "array", items: box, description: "boxes to repaint, drawn in red" },
            keep: { type: "array", items: box, description: "boxes to keep, drawn in green" },
            grid: { type: "boolean" },
            question: {
              type: "string",
              description: "ask Jarvis Vision about the preview, e.g. 'the pixel box [x0, y0, x1, y1] around the street sign' or 'are the red boxes on the sign?'",
            },
          },
          required: ["pictures"],
        },
        readOnly: true,
        run: async (a) => {
          const names = Array.isArray(a.pictures) ? a.pictures.slice(0, 12) : [a.pictures];
          const refs = [];
          for (const n of names) refs.push(await pictureRef(n));
          const out = (await studio("/pictures/preview", { method: "POST", body: { pictures: refs, boxes: a.boxes ?? [], keep: a.keep ?? [], grid: a.grid !== false } })) as PictureOut & { size?: number[] };
          let text = refs.length > 1 ? `Contact sheet of ${refs.length} pictures, numbered in order: ${refs.join(", ")}` : `${refs[0]} is ${out.size?.[0]}x${out.size?.[1]} pixels${out.gridStep ? `; grid lines every ${out.gridStep} px` : ""}. The preview is on the card.`;
          const question = str(a.question, 600);
          if (question && opts.look && out.preview) {
            const ctx =
              refs.length > 1
                ? `This is a numbered contact sheet of ${refs.length} pictures.`
                : `This preview of a ${out.size?.[0]}x${out.size?.[1]} pixel picture has yellow grid lines every ${out.gridStep} px, labelled with their pixel position along the top and left edges${(a.boxes as unknown[] | undefined)?.length ? "; red boxes mark what will be repainted" : ""}${(a.keep as unknown[] | undefined)?.length ? ", green boxes what is kept" : ""}. Give positions in the picture's own pixels, read from the grid labels.`;
            try {
              text += `\n\nJarvis Vision says: ${(await opts.look(out.preview, `${ctx}\n\n${question}`)).trim()}`;
            } catch (e) {
              text += `\n\n(Jarvis Vision couldn't look at it: ${e instanceof Error ? e.message : String(e)})`;
            }
          }
          return { ...shown(out, refs.length > 1 ? "Contact sheet" : "Preview"), text };
        },
      },
      {
        name: "composite_pictures",
        description: "Pastes part of one picture into another: source_box from the source, placed with its top-left at `at` on the base; optional scale, colour match, feathered edges and keying out a plain background",
        inputSchema: {
          type: "object",
          properties: {
            base: { type: "string" },
            source: { type: "string" },
            source_box: box,
            at: { type: "array", items: { type: "number" }, description: "[x, y] on the base" },
            scale: { type: "number" },
            feather: { type: "number", description: "soft edge in pixels (default 12)" },
            match: { type: "boolean", description: "match the colours to the base (default true)" },
            key: { type: "string", description: "make a plain background see-through: white, black or #rrggbb" },
          },
          required: ["base", "source", "source_box", "at"],
        },
        readOnly: true,
        run: async (a) => {
          const body = { base: await pictureRef(a.base), source: await pictureRef(a.source), source_box: a.source_box, at: a.at, scale: num(a.scale) ?? 1, feather: num(a.feather) ?? 12, match: a.match !== false, key: str(a.key, 8) };
          return shown((await studio("/pictures/composite", { method: "POST", body })) as PictureOut, "Made");
        },
      },
      {
        name: "finish_picture",
        description: "Finishing touches on a picture, whole or inside a box: auto contrast, brightness, contrast, saturation, warmth, sharpen, vignette, film grain",
        inputSchema: {
          type: "object",
          properties: {
            picture: { type: "string" },
            auto: { type: "boolean", description: "auto contrast (levels)" },
            brightness: { type: "number", description: "1 = as is, 0.5-2" },
            contrast: { type: "number", description: "1 = as is, 0.5-2" },
            saturation: { type: "number", description: "1 = as is, 0 = grey, up to 2" },
            warmth: { type: "number", description: "-1 cool to +1 warm" },
            sharpen: { type: "number", description: "0-3" },
            vignette: { type: "number", description: "0-1, darker corners" },
            grain: { type: "number", description: "0-1, film grain" },
            box,
          },
          required: ["picture"],
        },
        readOnly: true,
        run: async (a) => {
          const ops: Record<string, unknown> = {};
          for (const k of ["brightness", "contrast", "saturation", "warmth", "sharpen", "vignette", "grain"]) if (num(a[k]) !== undefined) ops[k] = num(a[k]);
          if (a.auto === true) ops.auto = true;
          const out = (await studio("/pictures/finish", { method: "POST", body: { picture: await pictureRef(a.picture), ops, ...(Array.isArray(a.box) ? { box: a.box } : {}) } })) as PictureOut;
          return shown(out, "Finished");
        },
      },
      {
        name: "convert_picture",
        description: "Converts a picture to png, jpg, webp, tiff or pdf",
        inputSchema: { type: "object", properties: { picture: { type: "string" }, to: { type: "string", enum: ["png", "jpg", "webp", "tiff", "pdf"] } }, required: ["picture", "to"] },
        readOnly: true,
        run: async (a) => {
          const out = (await studio("/pictures/convert", { method: "POST", body: { picture: await pictureRef(a.picture), to: str(a.to, 5) } })) as PictureOut;
          return out.preview ? shown(out, "Converted") : { text: `Converted: ${out.file}` };
        },
      },
      {
        name: "upscale_picture",
        description: "Makes a picture 4x larger and sharper (Real-ESRGAN on the graphics card), e.g. so a cover reaches 300 dpi for print",
        inputSchema: { type: "object", properties: { picture: { type: "string" } }, required: ["picture"] },
        readOnly: true,
        run: async (a) => {
          const job = await startJob({ type: "upscale", picture: await pictureRef(a.picture) });
          return waitJob(job.id);
        },
      },
      {
        name: "edit_picture",
        description: "Repaints parts of a picture from a description (remove something, replace it, even out a background) on the graphics card. Only the boxes change; keep boxes inside them stay as they are",
        inputSchema: {
          type: "object",
          properties: {
            picture: { type: "string" },
            prompt: { type: "string", description: "what the boxes should show instead, as a visual description" },
            boxes: { type: "array", items: box },
            keep: { type: "array", items: box },
            strength: { type: "number", description: "0.5-1.0, how freely to repaint (default 0.9)" },
          },
          required: ["picture", "prompt", "boxes"],
        },
        readOnly: true,
        run: async (a) => {
          const job = await startJob({ type: "edit", picture: await pictureRef(a.picture), prompt: str(a.prompt, 1500), boxes: a.boxes, keep: a.keep ?? [], ...(num(a.strength) !== undefined ? { strength: num(a.strength) } : {}) });
          return waitJob(job.id);
        },
      },
    ],
  };
}
