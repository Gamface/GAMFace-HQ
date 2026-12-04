import assert from "node:assert/strict";
import { test } from "node:test";
import { LiveSession, LiveSessions, SentenceSplitter, answerOf, isNoise, isSmallTalk, liveTurn, shortSpoken, spokenText, type LiveDeps, type LiveEvent } from "../src/hq/live";

test("spoken text drops markdown, links, code, emoji and thinking", () => {
  assert.equal(spokenText("<think>hmm</think>## Done ✅\n- **Saved** the [cover](http://x/y) to `pictures/a.png`. See https://example.com"), "Done Saved the cover to pictures/a.png. See");
  assert.equal(spokenText("```js\nx()\n```Here you go"), "Here you go");
});

test("sentences come out as soon as they end; long ones are cut at a comma", () => {
  const s = new SentenceSplitter();
  assert.deepEqual(s.push("Hello there. How"), ["Hello there."]);
  assert.deepEqual(s.push(" are you?"), []);
  assert.deepEqual(s.push(" Good"), ["How are you?"]);
  assert.deepEqual(s.flush(), ["Good"]);
  const t = new SentenceSplitter();
  assert.deepEqual(t.push("<think>plan the reply. carefully.</think>Sure. "), ["Sure."]);
  const long = new SentenceSplitter();
  const out = long.push("This is a fairly long sentence that keeps on going for a while, and then it goes on even more without stopping at all for a very long time and then some more words at the end");
  assert.equal(out.length, 1);
  assert.match(out[0], /for a while,$/);
});

test("yes, no, noise and small talk", () => {
  assert.equal(answerOf("Yes please"), "yes");
  assert.equal(answerOf("um, go ahead"), "yes");
  assert.equal(answerOf("No, don't."), "no");
  assert.equal(answerOf("what's the weather"), null);
  assert.ok(isNoise(" Thank you. ") && isNoise("you") && !isNoise("thank you for the song"));
  assert.ok(isSmallTalk("Hey Jarvis") && !isSmallTalk("hey, make a video of the cartoons I exported today"));
  assert.equal(shortSpoken("One two three. Four five six seven eight nine ten eleven twelve thirteen fourteen fifteen.", 8), "One two three four five six seven eight…".replace("three four", "three. Four"));
});

const fake = (over: Partial<LiveDeps> = {}): LiveDeps => ({
  route: async () => "planner",
  chat: async (_m, _s, onToken) => {
    for (const t of ["Sure", ", I can", " do that. ", "Anything", " else?"]) onToken(t);
    return "Sure, I can do that. Anything else?";
  },
  tools: null,
  card: () => ({ id: "c1", title: "Research", done: new Promise(() => {}) }),
  speak: async (text) => `wav:${text}`,
  ...over,
});

test("a turn is spoken sentence by sentence, in order, and remembered", async () => {
  const session = new LiveSession("s");
  const events: LiveEvent[] = [];
  await liveTurn(fake({ route: async () => assert.fail("small talk isn't routed") }), session, "hello", (e) => events.push(e));
  assert.deepEqual(events.filter((e) => e.type === "say").map((e) => (e as { text: string }).text), ["Sure, I can do that.", "Anything else?"]);
  assert.equal(events.at(-1)!.type, "done");
  assert.deepEqual(session.history.map((m) => m.role), ["user", "assistant"]);
});

test("a tool that changes something asks out loud and waits for yes", async () => {
  const session = new LiveSession("s");
  const events: LiveEvent[] = [];
  let ran = false;
  const deps = fake({
    route: async () => "tools",
    tools: async (_req, confirm) => {
      if (await confirm("Shall I add vocals to All Blacks?")) ran = true;
      return ran ? "Started the vocals job." : "Not done.";
    },
  });
  const turn = liveTurn(deps, session, "put lyrics on all blacks", (e) => events.push(e));
  while (!session.pending) await new Promise((r) => setTimeout(r, 5));
  assert.ok(events.some((e) => e.type === "say" && e.text === "Shall I add vocals to All Blacks? Yes or no?"));
  const answer: LiveEvent[] = [];
  await liveTurn(deps, session, "Yes, go ahead", (e) => answer.push(e));
  await turn;
  assert.ok(ran);
  assert.deepEqual(answer.map((e) => e.type), ["say", "done"]);
  assert.ok(events.some((e) => e.type === "say" && e.text === "Started the vocals job."));
});

test("a bigger job goes on the board and its headline comes back as news", async () => {
  const session = new LiveSession("s");
  let finish: (v: { ok: boolean; text: string }) => void = () => {};
  const deps = fake({ route: async () => "browser", card: () => ({ id: "c9", title: "Compare mics", done: new Promise((r) => (finish = r)) }) });
  const events: LiveEvent[] = [];
  await liveTurn(deps, session, "research the best podcast mics under 100 dollars", (e) => events.push(e));
  assert.ok(events.some((e) => e.type === "card" && e.id === "c9"));
  finish({ ok: true, text: "The Samson Q2U wins." });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(session.news[0].text, "Compare mics is done. The Samson Q2U wins.");
  assert.equal(session.news[0].card, "c9");
});

test("quiet turns get a filler; a new turn cancels the old one; old sessions are forgotten", async () => {
  const session = new LiveSession("s");
  const events: LiveEvent[] = [];
  const slow = fake({ fillerMs: 30, chat: async (_m, signal) => new Promise((r, j) => { const t = setTimeout(() => r("Done."), 120); signal.addEventListener("abort", () => { clearTimeout(t); j(new Error("aborted")); }); }) });
  await liveTurn(slow, session, "think about something hard please", (e) => events.push(e));
  assert.ok(events.some((e) => e.type === "say" && e.text === "Still on it."));
  const first: LiveEvent[] = [];
  const a = liveTurn(slow, session, "tell me a long story please", (e) => first.push(e));
  await new Promise((r) => setTimeout(r, 10));
  await liveTurn(fake(), session, "stop, something else instead", () => {});
  await a;
  assert.ok(!first.some((e) => e.type === "done"), "the interrupted turn ends quietly");
  const all = new LiveSessions(0);
  const s1 = all.get("x");
  await new Promise((r) => setTimeout(r, 2));
  assert.notEqual(all.get("x"), s1);
});
