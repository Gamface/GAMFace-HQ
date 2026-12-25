// Jarvis's web.research: web-agent on a local model first, Codex web search as the fallback.   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { goodEnough, research, webTools, type Call } from "../src/hq/web-research";
import { ToolsClient, toolsFor } from "../src/hq/tools";

const ANSWER = "Summary: the Samson Q2U and the Fifine K688 lead under $100.\n\n| Mic | Price | Link |\n|---|---|---|\n| Samson Q2U | $70 | https://example.com/q2u |";

function fakeCodex(result = "Codex found: Samson Q2U ($70), https://example.com") {
  const calls: { path: string; body?: unknown }[] = [];
  let polls = 0;
  const call: Call = async (path, init) => {
    calls.push({ path, body: init?.body });
    if (path === "/research") return { id: "aaaaaaaaaaaa", status: "queued" };
    polls++;
    return polls < 2 ? { id: "aaaaaaaaaaaa", status: "running" } : { id: "aaaaaaaaaaaa", status: "done", result };
  };
  return { call, calls };
}

test("a thin or apologetic answer doesn't count", () => {
  assert.ok(goodEnough(ANSWER));
  assert.ok(!goodEnough("Samson Q2U."));
  assert.ok(!goodEnough(`I couldn't find reliable information about that. ${"x".repeat(200)}`));
});

test("web-agent answers first, with the local model; Codex isn't touched", async () => {
  const codex = fakeCodex();
  let sent: unknown;
  const webagent: Call = async (_p, init) => {
    sent = init?.body;
    return { text: ANSWER };
  };
  const r = await research({ webagent, codex: codex.call, localModel: "qwen3:14b", pollMs: 1 }, { question: "best podcast mics under $100", format: "a table: mic, price, link", deep: true });
  assert.equal(r.text, ANSWER);
  assert.match(r.via, /web-agent with qwen3:14b/);
  assert.equal(codex.calls.length, 0);
  const b = sent as { prompt: string; skills?: string[]; maxSteps: number; format: string };
  assert.match(b.prompt, /Answer in this shape: a table: mic, price, link[\s\S]*source URL/);
  assert.deepEqual([b.skills, b.maxSteps, b.format], [["deep-research"], 40, "markdown"]);
});

test("Codex web search takes over when web-agent fails, is thin, is slow or isn't set up", async () => {
  for (const webagent of [
    (async () => {
      throw new Error("ollama refused tools");
    }) as Call,
    (async () => ({ text: "Not sure." })) as Call,
    (() => new Promise(() => {})) as Call,
    null,
  ]) {
    const codex = fakeCodex();
    const r = await research({ webagent, codex: codex.call, webagentMs: 30, pollMs: 1 }, { question: "best podcast mics under $100", format: "a table" });
    assert.match(r.text, /Codex found/);
    assert.equal(r.via, "Codex web search (ChatGPT subscription)");
    assert.match(r.note ?? "", /web-agent( failed|'s answer was too thin| isn't set up)/);
    assert.deepEqual(codex.calls[0], { path: "/research", body: { question: "best podcast mics under $100", format: "a table" } });
  }
  await assert.rejects(research({ webagent: null, codex: null }, { question: "anything at all here" }), /isn't set up/);
});

test("as Jarvis's tool: read-only (routines may use it), and it says which route answered", async () => {
  const client = new ToolsClient("", [webTools({ webagent: async () => ({ text: ANSWER }), codex: null, localModel: "qwen3:14b" })]);
  const servers = await client.list();
  assert.deepEqual(toolsFor({ routine: true }, servers).map((t) => `${t.server}.${t.name}`), ["web.research"]);
  const out = await client.call("web", "research", { question: "best podcast mics under $100", urls: ["https://example.com", "javascript:alert(1)"] });
  assert.equal(out.isError, false);
  assert.match(out.text, /Samson Q2U[\s\S]*\(Researched with web-agent with qwen3:14b/);
  const bad = await client.call("web", "research", { question: "x" });
  assert.equal(bad.isError, true);
});
