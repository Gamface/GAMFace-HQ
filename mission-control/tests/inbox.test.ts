// Tests for the Decision Inbox and Plan Markup.   npm test
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { QuestionStore, answerMessage, parseAsks, readyToDeliver, withoutInboxLines } from "../src/hq/inbox";
import { applyAnnotations, blockText, cleanAnnotations, planBlocks, reviewMessage } from "../src/hq/plans";
import type { PlanAnnotation } from "../src/hq/plans";
import { boardColumn } from "../src/schemas/agent";
import { dependenciesMet } from "../src/hq/taskstore";
import type { Task } from "../src/hq/taskstore";
import { TelegramBot, isCommand, questionCodeIn } from "../src/hq/telegram";

// --- Questions ---------------------------------------------------------------------

test("questions are taken out of an answer, with their options", () => {
  const out = parseAsks(
    'Built the page with Tailwind.\n\n<ask options="Postgres | SQLite|Postgres">Which database?</ask>\n<ask>Any brand colours?</ask>\n<ask options="a|b">A third one is dropped</ask>',
  );
  assert.equal(out.text, "Built the page with Tailwind.");
  assert.deepEqual(out.asks, [
    { question: "Which database?", options: ["Postgres", "SQLite"] },
    { question: "Any brand colours?", options: [] },
  ]);
  // A single option isn't a choice: it becomes an open question
  assert.deepEqual(parseAsks('<ask options="Yes">Go ahead?</ask>').asks[0].options, []);
  assert.deepEqual(parseAsks("No questions here.").asks, []);
  assert.deepEqual(parseAsks("<ask>   </ask>").asks, [], "empty questions are ignored");
});

function questionStore() {
  let now = 1000;
  const store = new QuestionStore(new DatabaseSync(":memory:"), () => now++);
  return store;
}

test("answering: a card gets its answers once every question it asked is settled", () => {
  const qs = questionStore();
  const [a, b] = qs.post({ id: "t1", title: "Landing page", agent: "coder" }, [
    { question: "Which database?", options: ["Postgres", "SQLite"] },
    { question: "Dark mode?", options: ["Yes", "No"] },
  ]);
  assert.match(a.code, /^[a-f0-9]{6}$/);
  assert.equal(qs.open().length, 2);
  assert.ok(qs.answer(a.code, "SQLite", "keep it simple"), "answers by short code too");
  assert.equal(qs.answer(a.id, "Postgres"), null, "a question is answered once");
  assert.deepEqual(readyToDeliver(qs, "t1", true), [], "waits for the other question");
  assert.ok(qs.dismiss(b.id));
  const ready = readyToDeliver(qs, "t1", true);
  assert.deepEqual(ready.map((q) => q.answer), ["SQLite"]);
  assert.deepEqual(readyToDeliver(qs, "t1", false), [], "a running card gets them when it finishes");
  const msg = answerMessage(ready);
  assert.match(msg, /You asked: Which database\?\nMy answer: SQLite\nNote: keep it simple/);
  qs.markDelivered(ready.map((q) => q.id));
  assert.deepEqual(readyToDeliver(qs, "t1", true), [], "delivered once");
  assert.equal(qs.recent().length, 2);
});

test("a card's new questions replace its old open ones; removing the card drops them", () => {
  const qs = questionStore();
  qs.post({ id: "t1", title: "x", agent: "planner" }, [{ question: "Old?", options: [] }]);
  qs.post({ id: "t1", title: "x", agent: "planner" }, [{ question: "New?", options: [] }]);
  assert.deepEqual(qs.open("t1").map((q) => q.question), ["New?"]);
  qs.post({ id: "t2", title: "y", agent: "planner" }, [{ question: "Other card?", options: [] }]);
  qs.dropTask("t1");
  assert.deepEqual(qs.open().map((q) => q.taskId), ["t2"]);
});

// --- Plans -------------------------------------------------------------------------

const PLAN = `Goal: a booking page for the salon.

## Steps
1. Coder builds the form in web/book.html
2. Browser checks the calendar API docs
   for rate limits
3. File saves a note to the vault

## Risks
- The API may need a paid plan

\`\`\`sh
npm run build
\`\`\``;

test("a plan splits into headings, list items, paragraphs and code", () => {
  const blocks = planBlocks(PLAN);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["paragraph", "heading", "list", "list", "list", "heading", "list", "code"],
  );
  assert.equal(blockText(blocks[1]), "Steps");
  assert.equal(blockText(blocks[3]), "Browser checks the calendar API docs\n   for rate limits", "wrapped lines stay with their item");
  assert.equal(blocks[7].raw, "```sh\nnpm run build\n```");
  for (const b of blocks) assert.equal(PLAN.slice(b.start, b.start + b.raw.length), b.raw, "offsets point into the plan");
});

test("cuts and replacements are applied; comments leave the text alone", () => {
  const blocks = planBlocks(PLAN);
  const id = (i: number) => blocks[i].id;
  const marks: PlanAnnotation[] = [
    { blockId: id(4), quote: blocks[4].raw, kind: "delete" },
    { blockId: id(2), quote: "web/book.html", kind: "replace", text: "web/booking.html" },
    { blockId: id(6), quote: "paid plan", kind: "comment", text: "We already pay for it" },
  ];
  const out = applyAnnotations(PLAN, marks);
  assert.match(out, /1\. Coder builds the form in web\/booking\.html/);
  assert.doesNotMatch(out, /File saves a note/);
  assert.match(out, /paid plan/);
  assert.doesNotMatch(out, /\n{3,}/);
  // Overlapping edits: the first one wins
  const twice = applyAnnotations(PLAN, [
    { blockId: id(2), quote: "Coder builds the form", kind: "replace", text: "Forge builds it" },
    { blockId: id(2), quote: "the form", kind: "delete" },
  ]);
  assert.match(twice, /Forge builds it in web\/book\.html/);
});

test("markup that no longer matches the plan is dropped", () => {
  const blocks = planBlocks(PLAN);
  const kept = cleanAnnotations(PLAN, [
    { blockId: blocks[2].id, quote: "Coder", kind: "comment", text: "use Forge" },
    { blockId: blocks[2].id, quote: "not in this block", kind: "delete" },
    { blockId: "b99", quote: "Coder", kind: "delete" },
    { blockId: blocks[2].id, quote: "Coder", kind: "comment", text: "   " },
    { blockId: blocks[2].id, quote: "Coder", kind: "bogus" as never },
  ]);
  assert.equal(kept.length, 1);
});

test("the review message: approve carries the edited plan, revise carries the markup", () => {
  const blocks = planBlocks(PLAN);
  const marks: PlanAnnotation[] = [
    { blockId: blocks[4].id, quote: blocks[4].raw, kind: "delete" },
    { blockId: blocks[2].id, quote: "Coder", kind: "comment", text: "Use the React template" },
  ];
  const approve = reviewMessage(PLAN, marks, "approve", "Ship by Friday");
  assert.match(approve, /^I approved the plan/);
  assert.match(approve, /THE APPROVED PLAN:\nGoal: a booking page/);
  assert.doesNotMatch(approve, /File saves a note/);
  assert.match(approve, /MY COMMENTS:\n- On “Coder”: Use the React template/);
  assert.match(approve, /My note: Ship by Friday/);
  const revise = reviewMessage(PLAN, marks, "revise");
  assert.match(revise, /^Revise the plan\. Don't start the work yet/);
  assert.match(revise, /- Cut: “3\. File saves a note to the vault”/);
  assert.match(revise, /whole revised plan/);
});

test("a plan waiting for review sits in Review and holds back cards that depend on it", () => {
  assert.equal(boardColumn({ status: "complete", plan: { status: "awaiting", version: 1, text: "", at: 0 } }), "review");
  assert.equal(boardColumn({ status: "complete", plan: { status: "approved", version: 1, text: "", at: 0 } }), "done");
  const card = (over: Partial<Task>): Task => ({ id: "x", prompt: "p", targetAgent: "planner", source: "ui", model: "", status: "complete", createdAt: 0, events: [], requestedAgent: "planner", ...over });
  const all = new Map<string, Task>();
  all.set("plan", card({ id: "plan", planFirst: true, plan: { status: "awaiting", version: 1, text: "", at: 0 } }));
  const next = card({ id: "next", status: "queued", dependsOn: ["plan"] });
  assert.equal(dependenciesMet(next, all), false);
  all.get("plan")!.plan!.status = "approved";
  assert.equal(dependenciesMet(next, all), true);
});

// --- Answering from Telegram ---------------------------------------------------------


type Sent = { method: string; body: Record<string, unknown> };

/** A bot with a fake Bot API; `refuse` makes sendMessage fail the way Telegram does ({ok:false}). */
async function withBot(run: (ctx: { bot: TelegramBot; sent: Sent[]; answered: string[]; submitted: string[]; open: Map<string, { question: string; options: string[] }> }) => Promise<void>, refuse = false) {
  const sent: Sent[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop()!;
    sent.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });
    const ok = !(refuse && method === "sendMessage");
    return new Response(JSON.stringify(ok ? { ok: true, result: { message_id: sent.length } } : { ok: false, description: "Bad Request: BUTTON_DATA_INVALID" }));
  }) as typeof fetch;
  const answered: string[] = [];
  const submitted: string[] = [];
  const open = new Map([
    ["abc123", { question: "Which database?", options: ["Postgres", "SQLite"] }],
    ["def456", { question: "Any brand colours?", options: [] }],
  ]);
  const bot = new TelegramBot("TOKEN", new Set(["42"]), {
    submit: (prompt) => (submitted.push(prompt), { taskId: "new-task" }),
    queueText: () => "",
    log: () => {},
    decide: (code) => code === "fed999",
    question: (code) => open.get(code),
    answerQuestion: (code, answer) => {
      if (!open.has(code)) return { ok: false, message: "That question isn't waiting any more." };
      answered.push(`${code}=${answer}`);
      open.delete(code);
      return { ok: true, message: `Answered: ${answer}.` };
    },
    dismissQuestion: (code) => open.delete(code),
    questionsText: () => [...open.entries()].map(([c, q]) => `${c}: ${q.question}`).join("\n"),
  });
  try {
    await run({ bot, sent, answered, submitted, open });
  } finally {
    globalThis.fetch = realFetch;
  }
}

const texts = (sent: Sent[]) => sent.filter((s) => s.method === "sendMessage").map((s) => String(s.body.text));
const toasts = (sent: Sent[]) => sent.filter((s) => s.method === "answerCallbackQuery").map((s) => String(s.body.text));

test("telegram: a question goes out with a button per option; button data stays small", async () => {
  await withBot(async ({ bot, sent }) => {
    const long = "x".repeat(120);
    await bot.sendQuestion("42", "❓ Jarvis asks: Which?\nOr /answer abc123 <your answer>", "abc123", [long, "SQLite"]);
    const rows = (sent[0].body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
    assert.deepEqual(rows.flat().map((b) => b.callback_data), ["aq:abc123:0", "aq:abc123:1", "aq:abc123:other", "aq:abc123:dismiss"]);
    for (const b of rows.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
    assert.ok(rows[0][0].text.length <= 60, "long option labels are shortened");
    // An open question gets a reply box instead of buttons
    await bot.sendQuestion("42", "Any brand colours? /answer def456", "def456", []);
    assert.equal((sent[1].body.reply_markup as { force_reply: boolean }).force_reply, true);
  });
});

test("telegram: Telegram refusing a question is an error, not silence", async () => {
  await withBot(async ({ bot }) => {
    await assert.rejects(bot.sendQuestion("42", "q", "abc123", ["A", "B"]), /BUTTON_DATA_INVALID/);
  }, true);
});

test("telegram: tapping an option answers; strangers and stale buttons do nothing", async () => {
  await withBot(async ({ bot, sent, answered }) => {
    await bot.handleCallback({ id: "c0", data: "aq:abc123:1", message: { message_id: 5, chat: { id: 99 } } });
    assert.deepEqual(answered, [], "a stranger's press is refused");
    assert.equal(toasts(sent).at(-1), "Not allowed");
    await bot.handleCallback({ id: "c1", data: "aq:abc123:1", message: { message_id: 5, chat: { id: 42 } } });
    assert.deepEqual(answered, ["abc123=SQLite"]);
    assert.ok(sent.some((s) => s.method === "editMessageReplyMarkup"), "the buttons are cleared");
    assert.ok(texts(sent).includes("Answered: SQLite."));
    await bot.handleCallback({ id: "c2", data: "aq:abc123:0", message: { message_id: 5, chat: { id: 42 } } });
    assert.deepEqual(answered, ["abc123=SQLite"], "a question is answered once");
    assert.equal(toasts(sent).at(-1), "That question isn't waiting any more.");
    // Approval buttons still work beside question buttons
    await bot.handleCallback({ id: "c3", data: "ap:fed999:once", message: { message_id: 6, chat: { id: 42 } } });
    assert.equal(toasts(sent).at(-1), "Approved.");
  });
});

test("telegram: “Something else…” then a reply answers; the question stays open until then", async () => {
  await withBot(async ({ bot, sent, answered, submitted, open }) => {
    await bot.handleCallback({ id: "c1", data: "aq:abc123:other", message: { message_id: 5, chat: { id: 42 } } });
    assert.ok(open.has("abc123"), "still open");
    assert.ok(!sent.some((s) => s.method === "editMessageReplyMarkup"), "its buttons stay");
    const prompt = sent.filter((s) => s.method === "sendMessage").at(-1)!;
    assert.match(String(prompt.body.text), /\/answer abc123/);
    assert.equal((prompt.body.reply_markup as { force_reply: boolean }).force_reply, true);
    await bot.handle({ chat: { id: 42 }, text: "MySQL, we already run it", reply_to_message: { text: String(prompt.body.text) } });
    assert.deepEqual(answered, ["abc123=MySQL, we already run it"]);
    assert.deepEqual(submitted, [], "a reply is an answer, not a new task");
  });
});

test("telegram: stale replies and bad /answer commands never start a task", async () => {
  await withBot(async ({ bot, sent, answered, submitted }) => {
    await bot.handle({ chat: { id: 42 }, text: "blue", reply_to_message: { text: "❓ Old question\nOr /answer 999999 <your answer>" } });
    assert.match(texts(sent).at(-1)!, /isn't waiting any more/);
    await bot.handle({ chat: { id: 42 }, text: "/answer" });
    await bot.handle({ chat: { id: 42 }, text: "/answer abc123" });
    await bot.handle({ chat: { id: 42 }, text: "/answer nope SQLite" });
    assert.deepEqual(submitted, []);
    assert.match(texts(sent).at(-1)!, /Use \/answer <code> <your answer>/);
    // Typed numbers are the answer itself, not an option number
    await bot.handle({ chat: { id: 42 }, text: "/answer def456 2 colours, navy and gold" });
    assert.deepEqual(answered, ["def456=2 colours, navy and gold"]);
    await bot.handle({ chat: { id: 42 }, text: "/questions" });
    assert.equal(texts(sent).at(-1), "abc123: Which database?");
    await bot.handle({ chat: { id: 42 }, text: "/dismiss abc123" });
    assert.equal(texts(sent).at(-1), "Dismissed (abc123).");
    // A plain message that isn't a reply is still a new task
    await bot.handle({ chat: { id: 42 }, text: "make me a logo" });
    assert.deepEqual(submitted, ["make me a logo"]);
    // Replies to other messages (an approval, a finished answer) are new tasks too
    await bot.handle({ chat: { id: 42 }, text: "and a banner", reply_to_message: { text: "Approved (fed999)." } });
    assert.deepEqual(submitted, ["make me a logo", "and a banner"]);
  });
});

test("telegram: the code in a question message is found from its text", () => {
  assert.equal(questionCodeIn("❓ Jarvis asks…\nOr /answer abc123 <your answer> · /dismiss abc123"), "abc123");
  assert.equal(questionCodeIn("“/answer 111111 x” said the agent\nOr /answer abc123 <your answer>"), "abc123", "the last one wins");
  assert.equal(questionCodeIn("no code here"), null);
  assert.equal(questionCodeIn(undefined), null);
});

test("telegram: a reply that starts with / is still an answer; real commands still run", async () => {
  await withBot(async ({ bot, sent, answered, submitted }) => {
    const q = "❓ Jarvis asks: Any brand colours?\nOr /answer def456 <your answer>";
    await bot.handle({ chat: { id: 42 }, text: "/srv/brand/colours.txt", reply_to_message: { text: q } });
    assert.deepEqual(answered, ["def456=/srv/brand/colours.txt"]);
    assert.deepEqual(submitted, []);
    await bot.handle({ chat: { id: 42 }, text: "/questions", reply_to_message: { text: q } });
    assert.equal(texts(sent).at(-1), "abc123: Which database?", "a command typed as a reply runs as the command");
  });
  assert.equal(isCommand("/status"), true);
  assert.equal(isCommand("/coder fix it"), true);
  assert.equal(isCommand("/answer@MyBot abc123 x"), true);
  assert.equal(isCommand("/srv/backups"), false);
  assert.equal(isCommand("plain"), false);
});

test("the Telegram copy of an answer leaves out its Inbox lines; questions come separately", () => {
  const answer = "Built the schema assuming Postgres.\n\n❓ Waiting in your Inbox: Which database? (Postgres / SQLite)\n❓ Waiting in your Inbox: Dark mode?";
  assert.equal(withoutInboxLines(answer), "Built the schema assuming Postgres.");
  assert.equal(withoutInboxLines("No questions.\n❓ A question mark at the start of a line is kept"), "No questions.\n❓ A question mark at the start of a line is kept");
});

test("answers not yet back on their card are found across every card, oldest first", () => {
  const qs = questionStore();
  const [a] = qs.post({ id: "t1", title: "x", agent: "planner" }, [{ question: "A?", options: [] }]);
  const [b] = qs.post({ id: "t2", title: "y", agent: "planner" }, [{ question: "B?", options: [] }]);
  qs.post({ id: "t3", title: "z", agent: "planner" }, [{ question: "Still open?", options: [] }]);
  qs.answer(a.id, "yes");
  qs.answer(b.id, "no");
  assert.deepEqual(qs.allUndelivered().map((q) => q.taskId), ["t1", "t2"], "open questions aren't included");
  qs.markDelivered([a.id]);
  assert.deepEqual(qs.allUndelivered().map((q) => q.taskId), ["t2"], "delivered ones drop out");
});
