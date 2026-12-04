// Bonsai 27B as a local OpenAI-compatible provider, and its "bonsai" nickname.   npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelRegistry } from "../src/hq/models";
import { builtinProviders } from "../src/hq/providers";
import { TaskStore } from "../src/hq/taskstore";

test("bonsai: a local provider only when BONSAI_BASE_URL is set, with the bonsai nickname", () => {
  assert.equal(builtinProviders({}).find((p) => p.id === "bonsai"), undefined);
  const p = builtinProviders({ BONSAI_BASE_URL: "http://192.168.4.101:8080/v1/" }).find((x) => x.id === "bonsai");
  assert.deepEqual(p && { kind: p.kind, baseUrl: p.baseUrl, local: p.local }, { kind: "openai", baseUrl: "http://192.168.4.101:8080/v1", local: true });
  const models = new ModelRegistry(new TaskStore(":memory:"), { model: "qwen3:14b", fastModel: "qwen3:4b", numCtx: 8192, think: false, bonsaiModel: "bonsai-27b" });
  assert.equal(models.settings().aliases.bonsai, "bonsai/bonsai-27b");
  const none = new ModelRegistry(new TaskStore(":memory:"), { model: "qwen3:14b", fastModel: "qwen3:4b", numCtx: 8192, think: false });
  assert.equal(none.settings().aliases.bonsai, undefined);
});
