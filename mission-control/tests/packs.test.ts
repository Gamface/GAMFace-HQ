import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { unzip, zip } from "../src/hq/epub";
import * as k from "../src/hq/packs";
import type { ChatMessage } from "../src/hq/ollama";

const SAID = [
  "We dropped the first sensor off the pier in 2019 and it sank straight to the bottom of the harbour.",
  "Nobody had told us that salt water, you know, eats cheap solder in about three weeks. So we started again.",
  "The second one lasted 14 months. It sent a reading every ten minutes and we never once touched it.",
  "What surprised me most was the fishermen. They began checking our page before they checked the weather.",
  "If you want to build one yourself, start small and expect to lose a few. That is how you learn the water.",
  "Next spring we will put forty of them along the coast, and every reading will be free for anyone to use.",
];
const passages = (n = 6): k.Passage[] => Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}`, start: i * 30, end: i * 30 + 28, text: SAID[i % SAID.length] }));
const make = (extra: Record<string, unknown> = {}, from = passages()) => {
  const p = k.newPack({ platforms: ["x", "linkedin"], ...extra }, { kind: "youtube", name: "Harbour sensors", youtube: "abcdefghijk", duration: from.length * 30 }, from);
  assert.ok(!("error" in p));
  return p;
};
const READ = {
  summary: "A team put sensors in a harbour.",
  points: [{ passage: "s1", text: "The first sensor sank." }, "The second lasted 14 months.", { passage: "s88", text: "Forty more are coming." }],
  quotes: [
    { passage: "s2", text: "Salt water eats cheap solder in about three weeks." },
    { passage: "s1", text: "They began checking our page before they checked the weather." },
    { passage: "s3", text: "We changed the world with our amazing sensors forever." },
  ],
  chapters: [
    { passage: "s1", title: "The first sensor" },
    { passage: "s3", title: "Trying again" },
    { passage: "s5", title: "Build your own" },
    { passage: "s99", title: "Nowhere" },
  ],
  clips: [
    { from: "s1", to: "s2", title: "It sank" },
    { from: "s2", to: "s6", title: "Too long" },
    { from: "s77", to: "s78", title: "Not there" },
  ],
};
const answers: Record<string, Record<string, unknown>> = {
  "For each clip": { clips: [{ n: 1, title: "The first one sank", headline: "Our first sensor sank in minutes." }, { n: 9, headline: "Nobody" }] },
  "show notes": { title: "Forty sensors", summary: "How it went, and 90% of it failed.", description: "See https://spam.example/x and [insert link].", takeaways: ["Start small."], people: [], resources: [] },
  "opening lines": { hooks: ["Our first sensor sank.", "Our first sensor sank."] },
  "one post for each": { x: "x".repeat(200) + ". " + "y".repeat(200), linkedin: "It lasted 14 months." },
  "newsletter email": { subject: "It sank", preview: "Then it didn't", body: "The first sensor sank. ".repeat(12) },
  "search listing": { title: "Harbour sensors", description: "d", keywords: ["harbour sensors"] },
};
const model = (over: Partial<k.PackModel> = {}): k.PackModel & { asked: string[] } => {
  const asked: string[] = [];
  const text = (m: ChatMessage[]) => m[m.length - 1].content;
  return {
    asked,
    json: async (m) => {
      asked.push(text(m));
      if (/^Part \d/.test(text(m))) return { json: READ, ref: "m" };
      if (/the limit is/.test(text(m))) return { json: { post: "The first sensor sank in 2019." }, ref: "m" };
      return { json: answers[Object.keys(answers).find((x) => text(m).includes(x))!] ?? {}, ref: "m" };
    },
    write: async () => ({ text: `<think>hm</think># A **harbour** story\n\n${"The sensor sank and we began again. ".repeat(40)}\n\n## Next\n\nMore.`, ref: "m" }),
    ...over,
  };
};
const run = async (p: k.Pack, m: k.PackModel) => {
  for (let i = 0; i < 50; i++) {
    const s = k.nextStep(p);
    if (!s) return;
    try {
      await k.runStep(p, s, m, new AbortController().signal);
      p.failures = 0;
    } catch (e) {
      k.failed(p, s, e);
    }
  }
  assert.fail("the pack never finished");
};

test("a pack is written step by step, and only what the source says gets in", async () => {
  const p = make({ website: "https://harbour.example/join", cta: "Join the list" });
  const m = model();
  await run(p, m);
  assert.equal(p.stage, "done");
  assert.deepEqual(p.draft.quotes.map((q) => [q.text, q.start]), [["Salt water eats cheap solder in about three weeks.", 30], ["They began checking our page before they checked the weather.", 90]], "made-up quotes are dropped, 'you know' may be left out, times are the source's");
  assert.deepEqual(p.draft.chapters, [{ time: 0, title: "The first sensor" }, { time: 60, title: "Trying again" }, { time: 120, title: "Build your own" }]);
  assert.equal(p.draft.clips.length, 1, "overlapping and unknown clips are left out");
  assert.deepEqual([p.draft.clips[0].start, p.draft.clips[0].end], [0, 58]);
  assert.deepEqual([p.draft.clips[0].title, p.draft.clips[0].hook], ["The first one sank", "Our first sensor sank in minutes"]);
  const posts = m.asked.find((t) => t.includes("one post for each"))!;
  assert.ok(posts.includes("What was really said") && posts.includes("eats cheap solder"), "a post is written with the source's own words beside its point");
  assert.equal(p.draft.notes!.description, "See and https://harbour.example/join.", "unknown links go, blanks become the user's address");
  assert.ok(p.warnings.some((w) => w.includes("the show notes") && w.includes("90")), p.warnings.join());
  assert.deepEqual(p.draft.hooks, ["Our first sensor sank."]);
  assert.deepEqual(p.draft.posts.map((x) => x.platform), ["x", "linkedin"]);
  assert.equal(p.draft.posts[0].text, "The first sensor sank in 2019.", "a post that's too long is asked for again");
  assert.equal(p.draft.blog!.title, "A harbour story");
  assert.ok(!p.draft.blog!.body.includes("think"));
  assert.ok(m.asked.every((t) => !/instagram/.test(t)), "only the platforms asked for");
});

test("bad answers leave a part out; a model that's off pauses the pack", async () => {
  const p = make();
  const good = model();
  await run(p, model({ json: async (m) => (m[1].content.includes("newsletter") ? { json: {}, ref: "" } : good.json(m)) }));
  assert.equal(p.stage, "done");
  assert.equal(p.draft.email, undefined);
  assert.ok(p.warnings.some((w) => w.startsWith("Left out the email")));
  assert.equal(k.redo(p, "email"), null);
  await run(p, good);
  assert.ok(p.draft.email && p.stage === "done" && !p.warnings.some((w) => w.includes("email")), "written again, and its warning goes");

  const off = make();
  await run(off, model({ json: async () => Promise.reject(new Error("connect ECONNREFUSED")) }));
  assert.ok(off.paused && /ECONNREFUSED/.test(off.error!));
  const empty = make();
  await run(empty, model({ json: async () => ({ json: {}, ref: "" }) }));
  assert.ok(empty.paused, "nothing usable at all: it stops rather than write from nothing");
});

test("paused during its last step, a finished pack isn't left paused", async () => {
  const p = make();
  await run(p, model());
  k.redo(p, "seo");
  const s = k.nextStep(p)!;
  p.paused = true;
  await k.runStep(p, s, model(), new AbortController().signal);
  assert.deepEqual([p.stage, p.paused], ["done", false]);
});

test("text without times gets no clips or chapters", async () => {
  const from = k.textPassages(SAID.join(" ") + "\n\n" + SAID.join(" "));
  assert.ok(from.every((x) => x.start === undefined && x.text.split(" ").length <= 110));
  const p = make({}, from);
  await run(p, model());
  assert.ok(!k.canClip(p) && !p.draft.clips.length && !p.draft.chapters.length && p.draft.quotes.length);
});

test("stretches cover every passage once, whatever the length", () => {
  const all = passages(400);
  const cut = k.stretches(all);
  assert.equal(cut[0][0], 0);
  assert.equal(cut.at(-1)![1], 400);
  cut.slice(1).forEach(([a], i) => assert.equal(a, cut[i][1]));
  const p = make({}, all);
  p.found = p.found.map(() => ({ summary: "s".repeat(1400), points: [{ text: "p".repeat(300) }], quotes: [], clips: [], chapters: [] }));
  assert.ok(k.digest(p, 9000).length < 9300);
});

test("chapters follow YouTube's rules", () => {
  const c = (...t: number[]) => t.map((time) => ({ time, title: `at ${time}` }));
  assert.deepEqual(k.tidyChapters(c(300, 100, 110), 1000).map((x) => x.time), [0, 100, 300]);
  assert.equal(k.tidyChapters(c(300, 100, 110), 1000)[0].title, "Intro");
  assert.deepEqual(k.tidyChapters(c(5, 200), 1000), [], "fewer than three isn't a chapter list");
  assert.equal(k.clock(3725), "1:02:05");
});

test("checks on figures, links and quote marks", () => {
  assert.deepEqual(k.unknownFigures("In 2019 it cost 1,200 and 45% failed; 3 sank #100days", "2019 1200"), ["45"]);
  assert.equal(k.cleanText("Go to [our page](https://a.com/x) or https://b.com.", "https://a.com", ""), "Go to our page (https://a.com/x) or");
  assert.equal(k.cleanText("Keep [Music] and (your ideas matter a great deal to every one of us here today)", "", ""), "Keep [Music] and (your ideas matter a great deal to every one of us here today)");
  for (const s of ["Ana (company founder) agreed.", "It works (your mileage may vary).", "A guest (name withheld) spoke."]) assert.equal(k.cleanText(s, "", "https://a.com"), s);
  assert.equal(k.cleanText("Join (link) or [Your Website] or (insert link here).", "", "https://a.com"), "Join https://a.com or https://a.com or https://a.com.");
  assert.equal(k.trimTo("One two three. Four five six", 20), "One two three.");
  assert.equal([...k.trimTo("word ".repeat(100), 50)].length <= 50, true);
  assert.equal(k.findQuote("the bottom of the harbour. Nobody had told us", passages())?.id, "s1", "a quote may run over into the next passage");
});

test("quotes are tidied, and whole sentences win over fragments", async () => {
  assert.equal(k.tidyQuote("we, uh, drove, you know, 60 % of it."), "We drove 60% of it.");
  assert.equal(k.tidyQuote("“As you know, it works.”"), "As you know, it works.");
  const from = passages();
  const card = "We can train the neural net to, you know, to tell, you know, which part of the terrain so that it can accelerate the, you know, the planning algorithm.";
  assert.equal(k.tidyQuote(card), "We can train the neural net to tell which part of the terrain so that it can accelerate the planning algorithm.");
  assert.ok(k.findQuote(k.tidyQuote(card), [{ id: "s1", text: card }]), "found with the stammer gone");
  assert.ok(k.findQuote(k.tidyQuote("Nobody had told us that salt water, you know, eats cheap solder"), from), "still found in the source");
  const p = make({ names: "Enceladus" });
  const m = model();
  await run(p, m);
  assert.ok(m.asked.every((t) => t.includes("Enceladus") || /the limit is/.test(t)));
  const f = p.found[0]!;
  f.quotes = ["One whole.", "Two whole.", "Three whole.", "Four whole.", "a fragment of"].map((text, i) => ({ id: String(i), text }));
  k.gather(p);
  assert.equal(p.draft.quotes.length, 4);
});

test("the user's edits are kept as written, within sense", async () => {
  const p = make();
  await run(p, model());
  p.draft.quotes[0].card = "a.png";
  const [q] = p.draft.quotes;
  assert.equal(k.editPack(p, { draft: { quotes: [{ id: q.id, text: q.text }], posts: [{ platform: "x", text: "Mine: 99%" }, { platform: "nope", text: "x" }] } }), null);
  assert.equal(p.draft.quotes[0].card, "a.png");
  assert.deepEqual(p.draft.posts, [{ platform: "x", text: "Mine: 99%" }]);
  k.editPack(p, { draft: { quotes: [{ id: q.id, text: "Changed words here" }] } });
  assert.equal(p.draft.quotes[0].card, undefined, "new words need a new card");
  assert.match(k.editPack(p, { draft: { clips: [{ start: 0, end: 200, title: "Long" }] } })!, /3 to 90 seconds/);
  assert.match(k.editPack(p, { draft: { clips: [{ start: 5000, end: 5020, title: "Late" }] } })!, /after the recording ends/);
  assert.match(k.editPack(p, { website: "javascript:x" })!, /full address/);
});

test("files: a zip that opens, and a spreadsheet that runs nothing", async () => {
  const p = make();
  await run(p, model());
  p.draft.clips[0].title = '=HYPERLINK("x")';
  assert.ok(k.clipsCsv(p).includes(`"'=HYPERLINK(""x"")"`));
  const names = unzip(zip(k.packFiles(p, [{ name: "quote-01.png", data: Buffer.from("x") }]))).map((e) => e.name);
  for (const n of ["everything.md", "show-notes.md", "youtube-description.txt", "posts/x.txt", "email.txt", "blog.md", "clips.csv", "cards/quote-01.png"]) assert.ok(names.includes(n), n);
  assert.match(k.youtubeDescription(p), /Chapters\n0:00 The first sensor/);
  assert.equal(k.slug("Café: 100% “Ünïque”"), "cafe-100-unique");
});

test("quote cards escape their words and fit long ones", () => {
  const svg = k.quoteCardSvg("Salt & <script> " + "water eats everything you own ".repeat(9), "A & B");
  assert.ok(svg.includes("&amp;") && !svg.includes("<script>"));
  assert.ok([...svg.matchAll(/ y="(\d+)"/g)].every((m) => Number(m[1]) <= 1000));
});

test("packs are saved and picked up again after a restart", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "packs-"));
  const store = new k.PackStore(dir);
  const p = make();
  store.save(p);
  const again = new k.PackStore(dir);
  assert.deepEqual(again.next()?.step, { kind: "read", n: 0 });
  assert.ok(!("passages" in k.packDetail(again.get(p.id)!)), "the page isn't sent the whole transcript");
  assert.ok(again.delete(p.id) && !new k.PackStore(dir).list().length);
  assert.equal(again.get("../../x"), undefined);
});
