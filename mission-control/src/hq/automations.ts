// Automations the harness runs by itself (see README-HQ, Automations):
//  - Health watch: ComfyUI, Ollama and the voice service are checked every few minutes; when
//    one goes down (or comes back) you get a notice, and a Telegram message when Telegram is on.
//  - Vault inbox: a note anywhere in the vault tagged #hq/task becomes a card (once per version
//    of the note), and a note in Plays/Ideas/ becomes a new play.
//  - Codex nightly: unchecked lines in the vault note HQ/Codex queue.md
//    ("- [ ] project: what to do") run as Codex jobs at night, one after another.
// The note files are only read, never changed; what was done is remembered in data/.
// This module only finds and decides; ui.ts does the work (cards, books, Codex, notices).

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

// --- Health watch ---------------------------------------------------------------------

export type Check = () => Promise<boolean>;

/** Remembers which services were up and reports changes (the first look only sets the baseline). */
export class HealthWatch {
  private last = new Map<string, boolean>();
  constructor(private readonly checks: Record<string, Check>) {}

  async run(): Promise<{ name: string; up: boolean }[]> {
    const changes: { name: string; up: boolean }[] = [];
    for (const [name, check] of Object.entries(this.checks)) {
      const up = await check().catch(() => false);
      const was = this.last.get(name);
      this.last.set(name, up);
      if (was !== undefined && was !== up) changes.push({ name, up });
    }
    return changes;
  }

  status(): Record<string, boolean | null> {
    return Object.fromEntries(Object.keys(this.checks).map((n) => [n, this.last.get(n) ?? null]));
  }
}

// --- Remembering what was done ----------------------------------------------------------

export class Done {
  private seen: Record<string, string>;
  constructor(private readonly file: string) {
    try {
      this.seen = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
    } catch {
      this.seen = {};
    }
  }
  has(key: string): boolean {
    return key in this.seen;
  }
  get(key: string): string | undefined {
    return this.seen[key];
  }
  set(key: string, value: string): void {
    this.seen[key] = value;
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.seen, null, 1));
  }
}

// --- Vault inbox ------------------------------------------------------------------------

const SKIP_DIRS = new Set([".obsidian", ".trash", ".git", "Backups", "Books", "node_modules"]);

function walk(dir: string, rel = "", out: string[] = [], depth = 0): string[] {
  if (depth > 8 || out.length > 5000) return out;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (n.startsWith(".") && n !== ".") continue;
    const full = path.join(dir, n);
    const r = rel ? `${rel}/${n}` : n;
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      // HQ's own folders: the brain's canon (HQ/), books and plays written by HQ, backups
      if (SKIP_DIRS.has(n) || (depth === 0 && (n === "HQ" || n === "Plays"))) continue;
      walk(full, r, out, depth + 1);
    } else if (n.toLowerCase().endsWith(".md") && st.size < 200_000) out.push(r);
  }
  return out;
}

export interface VaultNote {
  path: string;
  title: string;
  body: string;
  /** The note's content hash: a changed note counts as new */
  hash: string;
}

const TASK_TAG = /(^|\s)#hq\/task\b/i;
const strip = (s: string) => s.replace(/^---\n[\s\S]*?\n---\n/, "").trim();

/** Notes tagged #hq/task (in the text or in front matter tags), outside HQ's own folders. */
export function taskNotes(vault: string): VaultNote[] {
  if (!vault || !existsSync(vault)) return [];
  const out: VaultNote[] = [];
  for (const rel of walk(vault)) {
    const text = readFileSync(path.join(vault, rel), "utf8");
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
    if (!TASK_TAG.test(text.replace(/^---\n[\s\S]*?\n---\n/, "")) && !/tags:[^\n]*\bhq\/task\b/i.test(front) && !/^\s*-\s*hq\/task\s*$/im.test(front)) continue;
    const body = strip(text).replace(TASK_TAG, " ").trim();
    if (body.length < 5) continue;
    out.push({ path: rel, title: path.basename(rel, ".md"), body, hash: sha(text) });
  }
  return out;
}

/** Notes in Plays/Ideas/: each becomes a new play. */
export function playIdeas(vault: string): VaultNote[] {
  const dir = path.join(vault, "Plays", "Ideas");
  if (!vault || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.toLowerCase().endsWith(".md"))
    .map((n) => {
      const text = readFileSync(path.join(dir, n), "utf8");
      return { path: `Plays/Ideas/${n}`, title: path.basename(n, ".md"), body: strip(text), hash: sha(text) };
    })
    .filter((n) => n.body.length >= 10);
}

/** Whether a play idea asks for a screenplay rather than a stage play. */
export const wantsScreenplay = (text: string) => /\b(screenplay|screen ?play|film|movie|feature|short film|tv|pilot|episode)\b/i.test(text);

// --- Codex nightly ----------------------------------------------------------------------

export interface Chore {
  project: string;
  task: string;
  key: string;
}

/** Unchecked "- [ ] project: what to do" lines; checked ones are left alone. */
export function codexChores(text: string): Chore[] {
  const out: Chore[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*[-*]\s+\[ \]\s+([A-Za-z0-9._-]{1,80})\s*:\s*(.{5,2000})$/.exec(line);
    if (m) out.push({ project: m[1], task: m[2].trim(), key: sha(`${m[1]}|${m[2].trim()}`) });
  }
  return out;
}

/** "02:30" today (or tomorrow, once it's past) in local time, as epoch ms; null when not a time. */
export function nextAt(hhmm: string, now = new Date()): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  const at = new Date(now);
  at.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at.getTime();
}
