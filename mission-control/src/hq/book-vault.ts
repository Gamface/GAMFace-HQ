// Books and plays in the vault: every book is written as Markdown into the vault (the NAS),
// so it's readable in Obsidian, backed up with the vault and on GitHub with it.
//   Books/<Title>/<Title>.md   the manuscript (front matter + all written chapters)
//   Books/<Title>/Plan.md      the brief, settings, story bible and outline
//   Books/<Title>/cover.<ext>  the cover picture, when there is one
// Plays go in Plays/<Title>/ the same way. HQ keeps its own copy in data/books; the vault copy
// is rewritten whenever the book changes (a few seconds after, so a running book doesn't hammer
// the NAS). A renamed book moves its folder. Deleting a book in HQ leaves the vault copy alone.
// Nothing here goes under the vault's HQ/ folder, so the brain's canon sync doesn't read it.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bookMarkdown, type Book } from "./books";

/** A folder or file name that works on Windows, the NAS and in Obsidian. */
export function safeName(title: string): string {
  const n = title
    .replace(/[<>:"/\\|?*#^[\]\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
    .slice(0, 80)
    .trim();
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(n) || !n ? `Untitled ${n}`.trim() : n;
}

export const vaultSection = (book: Book) => (book.kind === "play" ? "Plays" : "Books");

const KIND_NAME: Record<Book["kind"], string> = { novel: "Novel", ebook: "Ebook", picture: "Picture book", puzzle: "Puzzle book", play: "Play" };
const yaml = (v: string) => JSON.stringify(v);

/** The manuscript and the plan as Markdown files. */
export function bookVaultFiles(book: Book): { name: string; text: string }[] {
  const title = book.title || "Untitled";
  const kind = book.kind === "play" ? (book.play?.format === "screen" ? "Screenplay" : "Stage play") : KIND_NAME[book.kind];
  const unit = book.kind === "play" ? "scene" : book.kind === "picture" ? "page" : book.kind === "puzzle" ? "puzzle" : "chapter";
  const written = book.chapters.filter((c) => c.text?.trim() || c.image || c.puzzle).length;
  const words = book.chapters.reduce((n, c) => n + (c.words ?? 0), 0);
  const front = [
    "---",
    `title: ${yaml(title)}`,
    book.subtitle ? `subtitle: ${yaml(book.subtitle)}` : "",
    `kind: ${yaml(kind)}`,
    `author: ${yaml(book.author)}`,
    book.genre ? `genre: ${yaml(book.genre)}` : "",
    `status: ${book.stage}${book.paused ? " (paused)" : ""}`,
    `${unit}s: ${written} of ${book.chapters.length || book.chapterCount}`,
    `words: ${words}`,
    `updated: ${new Date(book.updatedAt).toISOString()}`,
    `hq_id: ${book.id}`,
    `tags: [hq/${book.kind === "play" ? "play" : "book"}]`,
    "---",
  ]
    .filter(Boolean)
    .join("\n");
  const note = `> Written by Mission Control (HQ). Edit the book in HQ: this file is replaced when the book changes. Plan: [[${safeName(title)} - Plan|Plan]]`;
  const manuscript = `${front}\n\n${note}\n\n${bookMarkdown(book)}`;
  const outline = book.chapters.map((c, i) => `${i + 1}. **${c.title}**${c.beats ? ` — ${c.beats.replace(/\s+/g, " ").trim()}` : ""}${c.note ? `\n   *Note: ${c.note}*` : ""}`).join("\n");
  const plan = [
    front.replace(`tags: [hq/${book.kind === "play" ? "play" : "book"}]`, `tags: [hq/${book.kind === "play" ? "play" : "book"}, hq/plan]`),
    "",
    `# ${title}: plan`,
    "",
    `**${kind}** by ${book.author}. ${book.chapterCount} ${unit}s of about ${book.chapterWords} words.`,
    book.audience ? `\n**Audience:** ${book.audience}` : "",
    book.style ? `\n**Style:** ${book.style}` : "",
    "",
    "## Brief",
    "",
    book.brief,
    "",
    book.bible ? `## ${book.kind === "novel" || book.kind === "play" ? "Story bible" : book.kind === "picture" ? "Characters and style" : "Book plan"}\n\n${book.bible.replace(/^#\s/gm, "### ").replace(/^##\s/gm, "### ")}\n` : "",
    outline ? `## Outline\n\n${outline}\n` : "",
    `Manuscript: [[${safeName(title)}]]`,
  ]
    .filter((l) => l !== undefined)
    .join("\n");
  return [
    { name: `${safeName(title)}.md`, text: manuscript },
    { name: `${safeName(title)} - Plan.md`, text: `${plan}\n` },
  ];
}

export interface BookVaultOptions {
  /** Where HQ remembers each book's folder (in data/, not in the vault) */
  mapFile: string;
  cover?: (book: Book) => { data: Buffer; ext: string } | undefined;
  log?: (line: string) => void;
  delayMs?: number;
}

export class BookVault {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private dirs: Record<string, string> = {};

  constructor(
    private readonly root: string,
    private readonly opts: BookVaultOptions,
  ) {
    try {
      this.dirs = JSON.parse(readFileSync(opts.mapFile, "utf8")) as Record<string, string>;
    } catch {
      this.dirs = {};
    }
  }

  /** Only a mounted vault (one with its HQ folder): an empty mount point gets nothing. */
  enabled(): boolean {
    return Boolean(this.root) && existsSync(path.join(this.root, "HQ"));
  }

  /** Where a book is (or will be) in the vault, relative to it */
  where(book: Book): string {
    return this.dirs[book.id] ?? path.posix.join(vaultSection(book), safeName(book.title || `Untitled ${book.id}`));
  }

  schedule(book: Book): void {
    if (!this.enabled()) return;
    clearTimeout(this.timers.get(book.id));
    this.timers.set(
      book.id,
      setTimeout(() => {
        this.timers.delete(book.id);
        try {
          this.write(book);
        } catch (e) {
          this.opts.log?.(`couldn't write "${book.title}" to the vault: ${e instanceof Error ? e.message : String(e)}`);
        }
      }, this.opts.delayMs ?? 3000),
    );
  }

  /** Writes the book now. Returns its folder (relative to the vault), or null when the vault isn't there. */
  write(book: Book): string | null {
    if (!this.enabled()) return null;
    const want = path.posix.join(vaultSection(book), safeName(book.title || `Untitled ${book.id}`));
    let rel = this.dirs[book.id] ?? want;
    // Renamed (or turned into a play): move the folder, unless something else is already there
    if (rel !== want && existsSync(path.join(this.root, rel)) && !existsSync(path.join(this.root, want))) {
      mkdirSync(path.dirname(path.join(this.root, want)), { recursive: true });
      renameSync(path.join(this.root, rel), path.join(this.root, want));
      const old = path.basename(rel);
      for (const [from, to] of [
        [`${old}.md`, `${path.basename(want)}.md`],
        [`${old} - Plan.md`, `${path.basename(want)} - Plan.md`],
      ])
        if (existsSync(path.join(this.root, want, from))) renameSync(path.join(this.root, want, from), path.join(this.root, want, to));
      rel = want;
    } else if (rel !== want && !existsSync(path.join(this.root, rel))) rel = want;
    const dir = path.join(this.root, rel);
    mkdirSync(dir, { recursive: true });
    for (const f of bookVaultFiles(book)) {
      const file = path.join(dir, f.name);
      if (existsSync(file) && readFileSync(file, "utf8") === f.text) continue;
      writeFileSync(`${file}.tmp`, f.text);
      renameSync(`${file}.tmp`, file);
    }
    const cover = this.opts.cover?.(book);
    if (cover) {
      const file = path.join(dir, `cover.${cover.ext}`);
      if (!existsSync(file) || !readFileSync(file).equals(cover.data)) writeFileSync(file, cover.data);
    }
    if (this.dirs[book.id] !== rel) {
      this.dirs[book.id] = rel;
      mkdirSync(path.dirname(this.opts.mapFile), { recursive: true });
      writeFileSync(this.opts.mapFile, JSON.stringify(this.dirs, null, 1));
    }
    return rel;
  }

  /** Writes every book now (at start, and from the Books page). */
  writeAll(books: Book[]): { written: number; failed: string[] } {
    let written = 0;
    const failed: string[] = [];
    for (const b of books) {
      try {
        if (this.write(b)) written++;
      } catch (e) {
        failed.push(`${b.title || b.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { written, failed };
  }
}
