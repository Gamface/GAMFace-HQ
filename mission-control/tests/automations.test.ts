import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Done, HealthWatch, codexChores, nextAt, playIdeas, taskNotes, wantsScreenplay } from "../src/hq/automations";

test("health watch: the first look sets the baseline, then only changes are reported", async () => {
  let comfy = true;
  const w = new HealthWatch({ comfyui: async () => comfy, ollama: async () => { throw new Error("refused"); } });
  assert.deepEqual(await w.run(), []);
  assert.deepEqual(w.status(), { comfyui: true, ollama: false });
  comfy = false;
  assert.deepEqual(await w.run(), [{ name: "comfyui", up: false }]);
  assert.deepEqual(await w.run(), [], "still down: told once");
  comfy = true;
  assert.deepEqual(await w.run(), [{ name: "comfyui", up: true }]);
});

test("vault inbox: #hq/task notes outside HQ's folders, and play ideas", () => {
  const v = mkdtempSync(path.join(tmpdir(), "vault-"));
  for (const d of ["HQ", "Books/X", "Plays/Ideas", "Projects", ".obsidian"]) mkdirSync(path.join(v, d), { recursive: true });
  writeFileSync(path.join(v, "Projects", "Promo.md"), "Make three Shorts for the All Blacks song. #hq/task\n");
  writeFileSync(path.join(v, "Projects", "Front.md"), "---\ntags: [ideas, hq/task]\n---\nResearch podcast mics under $100.\n");
  writeFileSync(path.join(v, "Projects", "Untagged.md"), "Just a note about #hq stuff.\n");
  writeFileSync(path.join(v, "HQ", "Canon.md"), "Not me #hq/task\n");
  writeFileSync(path.join(v, "Books", "X", "X.md"), "Not me either #hq/task\n");
  writeFileSync(path.join(v, ".obsidian", "a.md"), "#hq/task\n");
  const notes = taskNotes(v);
  assert.deepEqual(notes.map((n) => n.path).sort(), ["Projects/Front.md", "Projects/Promo.md"]);
  const promo = notes.find((n) => n.title === "Promo")!;
  assert.equal(promo.body, "Make three Shorts for the All Blacks song.");
  const front = notes.find((n) => n.title === "Front")!;
  assert.equal(front.body, "Research podcast mics under $100.");
  writeFileSync(path.join(v, "Projects", "Promo.md"), "Make five Shorts for the All Blacks song. #hq/task\n");
  assert.notEqual(taskNotes(v).find((n) => n.title === "Promo")!.hash, promo.hash, "an edited note counts as new");

  writeFileSync(path.join(v, "Plays", "Ideas", "Last Chair.md"), "Two sisters clear out their father's barbershop.");
  writeFileSync(path.join(v, "Plays", "Ideas", "Tiny.md"), "hi");
  assert.deepEqual(playIdeas(v).map((p) => [p.path, p.title]), [["Plays/Ideas/Last Chair.md", "Last Chair"]]);
  assert.ok(wantsScreenplay("A short film about a lighthouse") && !wantsScreenplay("A one-act play for two actors"));
});

test("codex nightly: unchecked chores, a stable key each, and the next run time", () => {
  const chores = codexChores("# Queue\n- [ ] gamface-site: fix the failing tests in checkout\n- [x] gamface-site: done already\n- [ ] bad line without project\n* [ ] tools: update dependencies and run the tests\n");
  assert.deepEqual(chores.map((c) => [c.project, c.task]), [
    ["gamface-site", "fix the failing tests in checkout"],
    ["tools", "update dependencies and run the tests"],
  ]);
  assert.equal(codexChores("- [ ] gamface-site: fix the failing tests in checkout")[0].key, chores[0].key);
  const now = new Date(2026, 10, 30, 1, 0, 0);
  assert.equal(nextAt("02:30", now), new Date(2026, 10, 30, 2, 30).getTime());
  assert.equal(nextAt("00:30", now), new Date(2026, 11, 1, 0, 30).getTime(), "past today: tomorrow");
  assert.equal(nextAt("25:00", now), null);
  assert.equal(nextAt("soon", now), null);
});

test("what was done is remembered across restarts", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "done-")), "sub", "a.json");
  const d = new Done(file);
  assert.ok(!d.has("task:a.md"));
  d.set("task:a.md", "h1");
  assert.equal(new Done(file).get("task:a.md"), "h1");
});
