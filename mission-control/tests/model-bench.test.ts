// Jarvis's models.* tools: side-by-side model checks on Ollama, and the recommendation.   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { benchReport, factsFound, judgeRoute, judgeTool, modelTools, opensetSuite, recommend, type OpensetSuite } from "../src/hq/model-bench";
import { ToolsClient, toolsFor } from "../src/hq/tools";

/** A fake Ollama: qwen3:14b is installed; gemma3:27b gets pulled; gemma is slower and half on the GPU. */
function fakeOllama() {
  const pulled: string[] = [];
  let loaded = "qwen3:14b";
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { "Content-Type": "application/json" } });
    if (path === "/api/tags") return json({ models: [{ name: "qwen3:14b", size: 9.3 * 1024 ** 3 }, ...pulled.map((n) => ({ name: n, size: 17 * 1024 ** 3 }))] });
    if (path === "/api/pull") {
      pulled.push(String(body.model));
      return json({ status: "success" });
    }
    if (path === "/api/ps") return json({ models: [{ name: loaded, size: (loaded === "qwen3:14b" ? 10 : 18) * 1024 ** 3, size_vram: (loaded === "qwen3:14b" ? 10 : 9) * 1024 ** 3 }] });
    if (path === "/api/chat") {
      loaded = String(body.model);
      const sys = (body.messages as { content: string }[])[0].content;
      const gemma = loaded.startsWith("gemma");
      const content = sys.startsWith("You route") ? '{"agent":"tools","reason":"music"}' : sys.startsWith("You use tools") ? (gemma ? '{"answer":"I will do it"}' : '{"tool":"studio.add_vocals","args":{"song":"All Blacks"}}') : "<think>x</think>The bell rang once.";
      return json({ message: { content }, eval_count: 320, eval_duration: (gemma ? 40 : 10) * 1e9, load_duration: 2e9, prompt_eval_duration: 0.5e9 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, pulled };
}

test("judges: routing and tool-call JSON", () => {
  assert.ok(judgeRoute('{"agent":"tools"}') && !judgeRoute('{"agent":"planner"}') && !judgeRoute("not json"));
  assert.ok(judgeTool('{"tool":"studio.add_vocals","args":{"song":"All Blacks"}}') && !judgeTool('{"tool":"studio.list_songs","args":{}}'));
});

test("Jarvis compares models: asks first, pulls only when told, reports and recommends", async () => {
  const { fetchImpl, pulled } = fakeOllama();
  const client = new ToolsClient("", [modelTools("http://ollama", () => "ollama/qwen3:14b", fetchImpl)]);
  const servers = await client.list();
  assert.deepEqual(toolsFor({ routine: true }, servers).map((t) => t.name), ["installed"], "routines only see the read-only list");
  assert.match((await client.call("models", "installed", {})).text, /qwen3:14b \(9\.3 GB\)/);
  await assert.rejects(client.call("models", "compare", { models: ["qwen3:14b"] }), /needs your approval/);

  const noPull = await client.call("models", "compare", { models: ["qwen3:14b", "gemma3:27b"] }, { approved: true });
  assert.match(noPull.text, /gemma3:27b \| not installed/);
  assert.deepEqual(pulled, []);

  const out = await client.call("models", "compare", { models: ["qwen3:14b", "gemma3:27b"], pull: true }, { approved: true });
  assert.deepEqual(pulled, ["gemma3:27b"]);
  assert.match(out.text, /\| qwen3:14b \| 32 \| 2\.5 s \| 100% of 10 GB \| ✅ \| ✅ \|/);
  assert.match(out.text, /\| gemma3:27b \| 8 \| 2\.5 s \| 50% of 18 GB \| ✅ \| ❌ \|/);
  assert.match(out.text, /Fastest model that passed both JSON checks: qwen3:14b/);
  assert.match(out.text, /### gemma3:27b\n\nThe bell rang once\./, "thinking is left out of the samples");
});

test("the recommendation suggests a bigger model only when it passes and is quick enough", () => {
  const rows = [
    { model: "qwen3:14b", tokensPerSec: 32, sizeGB: 10, routeOk: true, toolOk: true },
    { model: "qwen3:30b", tokensPerSec: 28, sizeGB: 19, routeOk: true, toolOk: true },
  ];
  assert.match(recommend(rows, "ollama/qwen3:14b"), /Bigger and still quick enough: qwen3:30b \(28 tokens\/s\)/);
  assert.match(recommend([{ model: "x", tokensPerSec: 5, routeOk: true, toolOk: true }]), /keep the current model/);
  assert.match(benchReport([{ model: "y", error: "not installed" }]), /\| y \| not installed/);
});

test("openset: planted facts are found by any key, case-insensitive", () => {
  const keys = [["7319"], ["frog"], ["6:40", "6.40"]];
  assert.equal(factsFound("Code 7319, under the green FROG, ferry at 6.40.", keys), 3);
  assert.equal(factsFound("I don't know.", keys), 0);
});

/** A fake openset suite: 3 prompts, 4 problems (the grader passes those whose answer says "good"), 2 documents. */
function fakeSuite(graded: string[]): OpensetSuite {
  const user = (content: string) => [{ role: "user" as const, content }];
  return {
    prompts: [user("p1"), user("p2"), user("p3")],
    problems: ["good", "good", "bad", "good"].map((kind, i) => ({ id: `he-${i}`, messages: user(`code ${kind}`), entry_point: "f", src_prompt: "", test: "assert f()" })),
    contexts: [4096, 8192].map((ctx) => ({ ctx, messages: user(`document ${ctx}`) })),
    keys: [["7319"], ["frog"]],
    grade: async (_p, text) => {
      graded.push(text);
      return { pass: text.includes("good"), passRaw: text.includes("good") && !text.includes("demo") };
    },
  };
}

test("Jarvis runs openset-llm's tests when asked: speed, coding through the grader, long context", async () => {
  const calls: { ctx: number; predict: number; temperature: number; think: unknown }[] = [];
  const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { "Content-Type": "application/json" } });
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init?.body ? (JSON.parse(String(init.body)) as { messages?: { content: string }[]; options?: Record<string, number>; think?: unknown }) : {};
    if (path === "/api/tags") return json({ models: [{ name: "qwen3:14b", size: 9.3 * 1024 ** 3 }] });
    if (path === "/api/ps") return json({ models: [{ name: "qwen3:14b", size: 10 * 1024 ** 3, size_vram: 10 * 1024 ** 3 }] });
    if (path === "/api/chat") {
      const last = body.messages!.at(-1)!.content;
      calls.push({ ctx: body.options!.num_ctx, predict: body.options!.num_predict, temperature: body.options!.temperature, think: body.think });
      const content = last.startsWith("Put lyrics") ? '{"agent":"tools"}' : last.startsWith("Sing new") ? '{"tool":"studio.add_vocals","args":{"song":"All Blacks"}}' : last.startsWith("code good") ? "<think>hm</think>```python\ndef f(): return True  # good demo\n```" : last.startsWith("code") ? "def f(): return False" : last === "document 4096" ? "7319, under the frog." : last === "document 8192" ? "The code is 7319." : "Once upon a time.";
      const p = last.startsWith("p") ? Number(last.slice(1)) : 1;
      return json({ message: { content }, eval_count: 256, eval_duration: (p * 8) * 1e9, load_duration: 1e9, prompt_eval_count: 4000, prompt_eval_duration: 2e9 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const graded: string[] = [];
  const client = new ToolsClient("", [modelTools("http://ollama", () => "ollama/qwen3:14b", fetchImpl, async () => fakeSuite(graded))]);
  const plain = await client.call("models", "compare", { models: ["qwen3:14b"] }, { approved: true });
  assert.doesNotMatch(plain.text, /openset-llm tests/, "only when asked");
  assert.equal(graded.length, 0);

  calls.length = 0;
  const out = await client.call("models", "compare", { models: ["qwen3:14b"], openset: true }, { approved: true });
  // 24-prompt speed: tokens/s per prompt are 32, 16, 10.7 → median 16
  assert.match(out.text, /\| qwen3:14b \| 16 tokens\/s \| 3 s \| 75% \(3\/4\) \| 0% \| 2\/2 \(32 tokens\/s, reads 2000\/s\) \| 1\/2 \(32 tokens\/s, reads 2000\/s\) \| +\|/);
  assert.match(out.text, /Best at coding: qwen3:14b \(75%\)\. None found every fact at every size\./);
  assert.ok(graded.every((t) => !t.includes("<think>")), "thinking isn't graded");
  const openset = calls.slice(3); // after the writing, routing and tool-call checks
  assert.deepEqual(openset.map((c) => c.predict), [256, 256, 256, 512, 512, 512, 512, 128, 128]);
  assert.deepEqual(openset.map((c) => c.ctx), [4096, 4096, 4096, 4096, 4096, 4096, 4096, 4096, 8192]);
  assert.ok(openset.every((c) => c.temperature === 0 && c.think === false), "greedy, thinking off");
});

test("openset: a failing part is reported and the rest still runs; missing files say where to put them", async () => {
  const suite = fakeSuite([]);
  suite.grade = async () => {
    throw new Error("bench-grader: 503 not mounted");
  };
  const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { "Content-Type": "application/json" } });
  const fetchImpl = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/api/tags") return json({ models: [{ name: "mx", size: 1 }] });
    if (path === "/api/ps") return json({ models: [] });
    return json({ message: { content: "7319 frog" }, eval_count: 10, eval_duration: 1e9 });
  }) as typeof fetch;
  const client = new ToolsClient("", [modelTools("http://ollama", () => "ollama/mx", fetchImpl, async () => suite)]);
  const out = await client.call("models", "compare", { models: ["mx"], openset: true }, { approved: true });
  assert.match(out.text, /\| mx \| 10 tokens\/s \| 0 s \| failed: bench-grader: 503 not mounted \| +\| 2\/2/);

  const noFiles = new ToolsClient("", [modelTools("http://ollama", () => "ollama/mx", fetchImpl, () => opensetSuite("/nowhere", "http://grader"))]);
  const r = await noFiles.call("models", "compare", { models: ["mx"], openset: true }, { approved: true });
  assert.ok(r.isError);
  assert.match(r.text, /prompts24\.jsonl isn't in \/nowhere: clone github\.com\/opensetlabs\/openset-llm/);
});

test("openset: the suite loads their files and sends each answer to the grader", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openset-"));
  const msg = (content: string) => ({ messages: [{ role: "user", content }] });
  await writeFile(join(dir, "prompts24.jsonl"), [msg("a"), msg("b")].map((x) => JSON.stringify(x)).join("\n") + "\n");
  await writeFile(join(dir, "problems_q160.jsonl"), JSON.stringify({ id: "he-0", ...msg("c"), entry_point: "f", src_prompt: "def f():\n", test: "assert f()" }) + "\n");
  const prompts = Object.fromEntries([4096, 8192, 16384, 32768].map((n) => [String(n), { ctx: n, ...msg(`doc ${n}`) }]));
  await writeFile(join(dir, "ctx_prompts.json"), JSON.stringify({ facts: [], keys: [["7319"]], prompts }));
  const sent: unknown[] = [];
  const grader = (async (url: string, init?: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init!.body)) });
    return new Response(JSON.stringify({ pass: true, pass_raw: false }), { status: 200 });
  }) as typeof fetch;
  const s = await opensetSuite(dir, "http://bench-grader:3070/", grader);
  assert.equal(s.prompts.length, 2);
  assert.deepEqual(s.contexts.map((c) => c.ctx), [4096, 8192, 16384], "up to 16k");
  assert.deepEqual(await s.grade(s.problems[0], "def f(): return 1"), { pass: true, passRaw: false });
  assert.deepEqual(sent, [{ url: "http://bench-grader:3070/grade", body: { problem: { entry_point: "f", src_prompt: "def f():\n", test: "assert f()" }, text: "def f(): return 1" } }]);
});
