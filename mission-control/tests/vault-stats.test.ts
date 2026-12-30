import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { countVault, VaultStats, type VaultCount } from "../src/hq/vault-stats";

test("counts notes in every folder, not hidden ones, and finds the last change", async () => {
  const vault = mkdtempSync(path.join(tmpdir(), "vault-"));
  mkdirSync(path.join(vault, "a", "b"), { recursive: true });
  mkdirSync(path.join(vault, ".obsidian"));
  for (const f of ["one.md", "a/two.md", "a/b/three.md", "a/picture.png", ".obsidian/hidden.md"]) {
    writeFileSync(path.join(vault, f), "x");
    utimesSync(path.join(vault, f), 1000, 1000);
  }
  utimesSync(path.join(vault, "a/two.md"), 2000, 2000);
  assert.deepEqual(await countVault(vault), { notes: 3, lastChange: 2_000_000 });
  await assert.rejects(countVault(path.join(vault, "missing")));
});

test("a stalled drive never holds up the caller, and only one count runs", async () => {
  let calls = 0;
  let finish!: (c: VaultCount) => void;
  const stats = new VaultStats("/vault", 0, () => (calls++, new Promise((r) => (finish = r))));
  assert.equal(stats.snapshot(), null);
  assert.equal(stats.snapshot(), null);
  assert.equal(calls, 1);
  finish({ notes: 5, lastChange: 9 });
  await stats.settled();
  const s = stats.snapshot();
  assert.equal(s?.notes, 5);
  assert.equal(calls, 2);
  assert.equal(stats.snapshot()?.notes, 5);
});

test("recent numbers are reused, and a failed count keeps the last good ones", async () => {
  let calls = 0;
  const fresh = new VaultStats("/vault", 60_000, async () => (calls++, { notes: 1, lastChange: 1 }));
  fresh.snapshot();
  await fresh.settled();
  fresh.snapshot();
  assert.equal(calls, 1);

  let ok = true;
  const flaky = new VaultStats("/vault", 0, async () => {
    if (!ok) throw new Error("drive away");
    return { notes: 7, lastChange: 1 };
  });
  flaky.snapshot();
  await flaky.settled();
  ok = false;
  flaky.snapshot();
  await flaky.settled();
  assert.equal(flaky.snapshot()?.notes, 7);
  assert.equal(new VaultStats("").snapshot(), null);
});
