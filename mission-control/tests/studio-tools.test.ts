import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanLyrics, lyricShape, pickSong, studioTools, writeLyrics, type StudioSong } from "../src/hq/studio-tools";
import { ToolsClient, toolsFor } from "../src/hq/tools";
import { routeTask, setToolsSummary, toolsAvailable } from "../src/hq/team";

const SONGS: StudioSong[] = [
  { id: "aaaaaaaaaaaa", title: "GAMFACE-ALL BLACKS-INSTRU", status: "ready", duration: 150, bpm: 140, key: "F minor" },
  { id: "bbbbbbbbbbbb", title: "Night Drive", status: "new", duration: 60 },
  { id: "cccccccccccc", title: "Night Ride", status: "new", duration: 60 },
];

test("songs are picked by id, title or the words of a file name", () => {
  assert.equal(pickSong(SONGS, "aaaaaaaaaaaa").id, "aaaaaaaaaaaa");
  assert.equal(pickSong(SONGS, "all blacks").id, "aaaaaaaaaaaa");
  assert.equal(pickSong(SONGS, "C:\\Users\\aldra\\Music\\GAMFACE-ALL BLACKS-INSTRU.mp3".replace(/^.*\\/, "")).id, "aaaaaaaaaaaa");
  assert.equal(pickSong(SONGS, "gamface all blacks instru.mp3").id, "aaaaaaaaaaaa");
  assert.throws(() => pickSong(SONGS, "night"), /More than one song.*Night Drive.*Night Ride/);
  assert.throws(() => pickSong(SONGS, "us blacks track"), /No song called/);
});

test("lyrics come back in ACE-Step's format", () => {
  assert.equal(cleanLyrics("```\n**[Verse]**\n line one \n(Chorus)\nhook\n\n\n\nend\n```"), "[Verse]\nline one\n[Chorus]\nhook\n\nend");
  assert.match(lyricShape(60), /^\[Verse\].*\[Chorus\]/);
  assert.match(lyricShape(200), /\[Bridge\]/);
});

test("a story with characters goes to the studio's character video tool, when it's there", async () => {
  const ask = "Make a cartoon video about a bee called Bea";
  const never = (async () => { throw new Error("no model needed"); }) as never;
  try {
    setToolsSummary("studio: make_character_video", ["studio.make_character_video"]);
    assert.equal((await routeTask(never, "m", ask)).agent, "tools");
    setToolsSummary(null);
    assert.notEqual((await routeTask(never, "m", ask)).agent, "tools");
  } finally {
    setToolsSummary(null);
  }
  const jobs: Record<string, unknown>[] = [];
  const studio = async (_p: string, init: { body?: unknown } = {}) => (jobs.push(init.body as Record<string, unknown>), { id: "dddddddddddd", title: "Explainer: Bea" });
  const client = new ToolsClient("", [studioTools({ studio, chat: never })]);
  await client.list();
  const args = { title: "Bea", characters: [{ name: "Bea", look: "a round bee" }], script: "[Bea | a garden]\nBea woke up early." };
  await assert.rejects(client.call("studio", "make_character_video", args), /needs your approval/);
  const out = await client.call("studio", "make_character_video", args, { approved: true });
  assert.match(out.text, /Started "Explainer: Bea".*one pose/s);
  assert.deepEqual([jobs[0].type, jobs[0].style, jobs[0].characters], ["explainer", "3d cartoon", args.characters]);
  assert.equal((await client.call("studio", "make_character_video", { ...args, characters: [] }, { approved: true })).isError, true);
});

test("the lyric writer is briefed with the song's length, tempo and key", async () => {
  let seen = "";
  const chat = async (_m: string, messages: { content: string }[]) => {
    seen = messages[1].content;
    return { lyrics: "[Verse]\nblack on black\nwe ride\n[Chorus]\nall blacks" };
  };
  const out = await writeLyrics(chat as never, { theme: "loyalty", seconds: 150, bpm: 140, key: "F minor" });
  assert.match(out, /^\[Verse\]/);
  assert.match(seen, /150 seconds at 140 BPM in F minor/);
  await assert.rejects(writeLyrics((async () => ({ lyrics: "" })) as never, { theme: "x" }), /didn't return any lyrics/);
});

test("Jarvis's studio tools: add vocals writes lyrics and starts the job; nothing changes without approval", async () => {
  const calls: { path: string; method?: string; body?: unknown }[] = [];
  const studio = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    calls.push({ path, ...init });
    if (path === "/songs") return { songs: SONGS };
    if (path === "/jobs" && init.method === "POST") return { id: "dddddddddddd", title: "Add vocals: GAMFACE-ALL BLACKS-INSTRU" };
    if (path.endsWith("/retry")) return { id: "ffffffffffff", title: "Add vocals: GAMFACE-ALL BLACKS-INSTRU" };
    if (path.startsWith("/import")) return { files: [{ path: "GAMFACE-ALL BLACKS-INSTRU.mp3", sizeMB: 3.4 }] };
    if (path === "/songs/import") return { id: "eeeeeeeeeeee", title: "GAMFACE-ALL BLACKS-INSTRU", duration: 150, importedFrom: "GAMFACE-ALL BLACKS-INSTRU.mp3" };
    throw new Error("unexpected " + path);
  };
  const chat = async () => ({ lyrics: "[Verse]\nblack on black\nwe ride\n[Chorus]\nall blacks" });
  const client = new ToolsClient("", [studioTools({ studio, chat: chat as never })]);
  const servers = await client.list();
  assert.deepEqual(servers.map((s) => s.name), ["studio"]);
  const ro = toolsFor({ routine: true }, servers).map((t) => t.name);
  assert.ok(!ro.includes("import_song") && !ro.includes("add_vocals") && !ro.includes("make_song"), "routines only get the read-only ones");
  assert.ok(ro.includes("write_lyrics") && ro.includes("picture_text") && ro.includes("upscale_picture"));

  await assert.rejects(client.call("studio", "add_vocals", { song: "all blacks" }), /needs your approval/);
  const found = await client.call("studio", "find_music", { query: "C:\\Users\\aldra\\Music\\GAMFACE-ALL BLACKS-INSTRU.mp3" });
  assert.match(found.text, /GAMFACE-ALL BLACKS-INSTRU\.mp3 \(3\.4 MB\)/);
  assert.equal(calls.at(-1)!.path, "/import?q=GAMFACE-ALL%20BLACKS-INSTRU", "searched by the file name");

  const imported = await client.call("studio", "import_song", { path: "C:\\Users\\aldra\\Music\\GAMFACE-ALL BLACKS-INSTRU.mp3" }, { approved: true });
  assert.match(imported.text, /Added "GAMFACE-ALL BLACKS-INSTRU" \(id eeeeeeeeeeee/);

  const out = await client.call("studio", "add_vocals", { song: "all blacks", style: "male rapper" }, { approved: true });
  assert.equal(out.isError, false, out.text);
  assert.match(out.text, /Started .*job dddddddddddd.*Lyrics used:\n\[Verse\]/s);
  const job = calls.find((c) => c.path === "/jobs")!.body as Record<string, unknown>;
  assert.deepEqual({ type: job.type, song: job.song, prompt: job.prompt }, { type: "vocals", song: "aaaaaaaaaaaa", prompt: "male rapper" });

  await assert.rejects(client.call("studio", "retry_job", { job: "dddddddddddd" }), /needs your approval/);
  const again = await client.call("studio", "retry_job", { job: "dddddddddddd", lyrics: "[Verse]\nnew words" }, { approved: true });
  assert.match(again.text, /Started again: .*job ffffffffffff/);
  assert.deepEqual(calls.at(-1), { path: "/jobs/dddddddddddd/retry", method: "POST", body: { lyrics: "[Verse]\nnew words" } });

  const bad = await client.call("studio", "add_vocals", { song: "night" }, { approved: true });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /More than one song/);
});

test("Jarvis's clip tools: recent exports are copied into a media folder and made into a video", async () => {
  const calls: { path: string; method?: string; body?: unknown }[] = [];
  const studio = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    calls.push({ path, ...init });
    if (path === "/songs") return { songs: SONGS };
    if (path.startsWith("/shared")) return { files: [{ path: "toonbee-cartoon.mp4", folder: "downloads", sizeMB: 12, modified: Date.now() }, { path: "doodle.mp4", folder: "downloads", sizeMB: 4, modified: Date.now() - 3600_000 }] };
    if (path === "/media/import") return { folder: "cartoons", name: String((init.body as { path: string }).path) };
    if (path === "/jobs") return { id: "gggggggggggg", title: "Beat-cut edit" };
    throw new Error("unexpected " + path);
  };
  const client = new ToolsClient("", [studioTools({ studio, chat: (async () => ({})) as never })]);
  const found = await client.call("studio", "find_clips", { recent_hours: 24 });
  assert.match(found.text, /downloads: toonbee-cartoon\.mp4 \(12 MB/);
  assert.equal(calls.at(-1)!.path, "/shared?kind=video&q=&recent=24");

  await assert.rejects(client.call("studio", "add_clips", { recent_hours: 24, folder: "cartoons" }), /needs your approval/);
  const added = await client.call("studio", "add_clips", { recent_hours: 24, folder: "cartoons" }, { approved: true });
  assert.match(added.text, /In media folder "cartoons": toonbee-cartoon\.mp4, doodle\.mp4/);
  assert.deepEqual(calls.filter((c) => c.path === "/media/import").map((c) => c.body), [
    { path: "toonbee-cartoon.mp4", folder: "cartoons" },
    { path: "doodle.mp4", folder: "cartoons" },
  ]);

  const video = await client.call("studio", "make_video", { kind: "beat_edit", clips: "cartoons", song: "all blacks" }, { approved: true });
  assert.match(video.text, /Started Beat-cut edit \(job gggggggggggg\)/);
  assert.deepEqual(calls.at(-1)!.body, { type: "beat_edit", title: undefined, aspect: "16:9", media: "media/cartoons", song: "aaaaaaaaaaaa", pace: "medium" });
});

test("the studio tools make the Tools teammate available on their own", () => {
  setToolsSummary("studio: add_vocals (asks first: Sings lyrics…)", ["studio.add_vocals"]);
  assert.equal(toolsAvailable(), true);
  setToolsSummary(null);
});

test("picture tools: a card picture goes to the studio, edits wait for the job and show the result", async () => {
  const calls: { path: string; method?: string; body?: unknown }[] = [];
  let polls = 0;
  const studio = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    calls.push({ path, ...init });
    if (path === "/pictures" && init.method === "POST") return { path: "pictures/images-sunset.png", width: 1216, height: 832 };
    if (path === "/pictures") return { pictures: [{ path: "outputs/pictures/cover-1a2b3c/cover-4x.png", name: "cover-4x.png", width: 4864, height: 3328 }] };
    if (path === "/pictures/text") return { file: "outputs/pictures/x-text/x-text.png", width: 1216, height: 832, preview: "QUJD" };
    if (path === "/jobs" && init.method === "POST") return { id: "ffffffffffff", title: "Repaint" };
    if (path === "/jobs/ffffffffffff") return ++polls < 2 ? { id: "ffffffffffff", title: "Repaint", status: "running", progress: "repainting" } : { id: "ffffffffffff", title: "Repaint", status: "done", result: { message: "Repainted 1 part", picture: "outputs/pictures/e/e.png" } };
    if (path.startsWith("/pictures/thumb")) return { path: "outputs/pictures/e/e.png", width: 1216, height: 832, preview: "REVG" };
    throw new Error("unexpected " + path);
  };
  const client = new ToolsClient("", [studioTools({ studio, chat: (async () => ({})) as never, cardFile: (n) => (n === "images-sunset.png" ? Buffer.from("png") : null), jobWaitMs: 10_000 })]);
  const text = await client.call("studio", "picture_text", { picture: "images-sunset.png", title: "ALL BLACKS" });
  assert.equal(text.isError, false, text.text);
  assert.equal(text.media?.[0].mimeType, "image/jpeg");
  assert.deepEqual((calls.find((c) => c.path === "/pictures/text")!.body as { picture: string }).picture, "pictures/images-sunset.png", "the card picture was added first");
  const named = await client.call("studio", "upscale_picture", { picture: "cover 4x" });
  assert.equal(named.isError, false);
  assert.equal((calls.filter((c) => c.path === "/jobs").at(-1)!.body as { picture: string }).picture, "outputs/pictures/cover-1a2b3c/cover-4x.png", "found by name");
  polls = 0;
  const edit = await client.call("studio", "edit_picture", { picture: "outputs/pictures/x.png", prompt: "clear sky", boxes: [[0, 0, 10, 10]] });
  assert.match(edit.text, /Repainted 1 part: outputs\/pictures\/e\/e\.png \(1216x832\)/);
  assert.equal(edit.media?.[0].data, "REVG");
});

test("the picture preview can ask Jarvis Vision where things are, reading the grid", async () => {
  let asked: { jpeg: string; q: string } | null = null;
  const studio = async (path: string) => {
    if (path === "/pictures/preview") return { file: "outputs/pictures/p/p-grid.jpg", width: 1216, height: 832, size: [1216, 832], gridStep: 100, preview: "R1JJRA" };
    throw new Error("unexpected " + path);
  };
  const look = async (jpeg: string, q: string) => {
    asked = { jpeg, q };
    return "The sign is at about [820, 140, 1010, 330].";
  };
  const client = new ToolsClient("", [studioTools({ studio, chat: (async () => ({})) as never, look })]);
  const out = await client.call("studio", "preview_picture", { pictures: ["outputs/pictures/x.png"], question: "the pixel box around the street sign" });
  assert.match(out.text, /grid lines every 100 px[\s\S]*Jarvis Vision says: The sign is at about \[820, 140, 1010, 330\]/);
  assert.equal(asked!.jpeg, "R1JJRA");
  assert.match(asked!.q, /1216x832 pixel picture has yellow grid lines every 100 px[\s\S]*street sign/);
  const plain = await client.call("studio", "preview_picture", { pictures: ["outputs/pictures/x.png"] });
  assert.doesNotMatch(plain.text, /Jarvis Vision/, "no question, no vision call");
});
