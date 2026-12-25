// Jarvis's models.* tools: side-by-side model checks on Ollama, and the recommendation.   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { benchReport, judgeRoute, judgeTool, modelTools, recommend } from "../src/hq/model-bench";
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
