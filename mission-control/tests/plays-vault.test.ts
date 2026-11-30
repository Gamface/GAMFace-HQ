import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BookVault, bookVaultFiles, safeName } from "../src/hq/book-vault";
import { biblePrompt, bookMarkdown, chapterPrompt, cleanChapter, describeStep, newBook, outlinePrompt, type Book } from "../src/hq/books";

const play = (format: "stage" | "screen") => {
  const b = newBook({ kind: "play", playFormat: format, brief: "Two sisters clear out their late father's barbershop and find his unsent letters.", title: "The Last Chair", author: "A. Miller" }) as Book;
  assert.ok(!("error" in b));
  return b;
};

test("plays: stage plays and screenplays get their own defaults, plan and script format", () => {
  const stage = play("stage");
  assert.equal(stage.kind, "play");
  assert.deepEqual(stage.play, { format: "stage" });
  assert.equal(stage.chapterCount, 12);
  const screen = play("screen");
  assert.equal(screen.chapterCount, 30);
  assert.equal(screen.chapterWords, 700);
  assert.match(biblePrompt(stage)[0].content, /stage play/);
  assert.match(biblePrompt(stage)[1].content, /## Cast/);
  assert.match(biblePrompt(screen)[1].content, /INT\.\/EXT\./);
  assert.match(outlinePrompt(stage)[1].content, /exactly 12 scenes/);
  stage.bible = "## Cast\nMARA — 40";
  stage.chapters = [{ title: "Closing time", beats: "Mara arrives." }, { title: "Letters", beats: "They find the box." }];
  const write = chapterPrompt(stage, 1, 20000);
  assert.match(write[0].content, /\*\*NAME:\*\*/);
  assert.match(write[1].content, /NOW WRITE SCENE 2: Letters/);
  assert.match(write[1].content, /final scene: bring the play to its end/);
  assert.match(chapterPrompt({ ...screen, bible: "x", chapters: stage.chapters }, 0, 20000)[0].content, /\*\*INT\. KITCHEN — NIGHT\*\*/);
  assert.equal(describeStep(stage, { kind: "chapter", n: 0 }), "Writing scene 1 of 2");
  assert.equal(cleanChapter("## Scene 2: Letters\n\n*(A barbershop.)*\n\n**MARA:** Hello.", "Letters"), "*(A barbershop.)*\n\n**MARA:** Hello.");
  stage.chapters[0].text = "**MARA:** We close at six.";
  assert.match(bookMarkdown(stage), /## Scene 1: Closing time\n\n\*\*MARA:\*\* We close at six\./);
});

test("vault: safe names, manuscript with front matter, and a plan", () => {
  assert.equal(safeName('What: "Now"? / Part 2.'), "What Now Part 2");
  assert.equal(safeName("CON"), "Untitled CON");
  const b = play("stage");
  b.bible = "## Logline\nSisters.";
  b.chapters = [{ title: "Closing time", beats: "Mara arrives.", text: "**MARA:** Hi.", words: 2 }];
  const [ms, plan] = bookVaultFiles(b);
  assert.equal(ms.name, "The Last Chair.md");
  assert.match(ms.text, /^---\ntitle: "The Last Chair"\nkind: "Stage play"/);
  assert.match(ms.text, /hq_id: [a-f0-9]{12}\ntags: \[hq\/play\]/);
  assert.match(ms.text, /scenes: 1 of 1/);
  assert.match(ms.text, /\*\*MARA:\*\* Hi\./);
  assert.equal(plan.name, "The Last Chair - Plan.md");
  assert.match(plan.text, /## Story bible\n\n### Logline/);
  assert.match(plan.text, /1\. \*\*Closing time\*\* — Mara arrives\./);
});

test("vault: books and plays land in Books/ and Plays/, move when renamed, and only a mounted vault is used", () => {
  const root = mkdtempSync(path.join(tmpdir(), "vault-"));
  const data = mkdtempSync(path.join(tmpdir(), "data-"));
  const v = new BookVault(root, { mapFile: path.join(data, "map.json"), cover: () => ({ data: Buffer.from("png"), ext: "png" }) });
  const b = play("stage");
  assert.equal(v.write(b), null, "no HQ folder: not mounted, nothing written");
  mkdirSync(path.join(root, "HQ"));
  assert.equal(v.write(b), "Plays/The Last Chair");
  assert.deepEqual(readdirSync(path.join(root, "Plays/The Last Chair")).sort(), ["The Last Chair - Plan.md", "The Last Chair.md", "cover.png"]);
  b.title = "The Final Chair";
  assert.equal(v.write(b), "Plays/The Final Chair");
  assert.ok(!existsSync(path.join(root, "Plays/The Last Chair")));
  assert.ok(existsSync(path.join(root, "Plays/The Final Chair/The Final Chair.md")));
  assert.ok(!existsSync(path.join(root, "Plays/The Final Chair/The Last Chair.md")));
  // HQ remembers the folder across restarts
  assert.equal(new BookVault(root, { mapFile: path.join(data, "map.json") }).where(b), "Plays/The Final Chair");
  const novel = newBook({ kind: "novel", brief: "A lighthouse keeper finds a message from her future self.", title: "Storm Light" }) as Book;
  const all = v.writeAll([b, novel]);
  assert.equal(all.written, 2);
  assert.match(readFileSync(path.join(root, "Books/Storm Light/Storm Light.md"), "utf8"), /kind: "Novel"/);
});
