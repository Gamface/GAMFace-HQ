// Live talk: a spoken conversation with Jarvis on the local voice service (Whisper hears,
// Kokoro speaks). Ideas from The AI Automators' HAL 9001 guide, on HQ's own stack:
//  - replies are spoken sentence by sentence while the model is still writing, so the first
//    words come within a second or two;
//  - you can interrupt (the page stops playback and cancels the turn);
//  - spoken answers are short, with no markdown, lists or links;
//  - "Still on it." when a turn has been quiet for a few seconds;
//  - bigger jobs go on the board as cards, and Jarvis says the headline when one finishes;
//  - a tool that changes something asks out loud, and you answer yes or no.
// This module has no HTTP, model or voice code of its own: ui.ts passes those in.

import type { ChatMessage } from "./ollama";
import type { AgentKey } from "./team";

export const LIVE_SYSTEM = [
  "You are Jarvis, the user's assistant in Mission Control, talking with them out loud in a live voice call.",
  "Speak naturally, like a quick, friendly colleague. Keep each reply under about 25 words unless they ask for more detail.",
  "Never use markdown, bullet points, headings, emoji, code or links: everything you write is read aloud.",
  "Say numbers and times the way people say them. Ask one short question if something is unclear.",
  "You can't see the screen. Studio work, books, pictures, videos and coding go to your tools or to cards on the board, which happen automatically; don't claim you did something you didn't.",
].join("\n");

/** Words that mean yes or no, for spoken confirmations. */
const YES = /^(yes|yeah|yep|yup|sure|ok(ay)?|go( ahead)?|do it|please( do)?|confirm(ed)?|absolutely|of course|sounds good|affirmative|correct|right)\b/i;
const NO = /^(no|nope|nah|don'?t|do not|stop|cancel|never ?mind|wait|hold on|not now|negative)\b/i;

export function answerOf(text: string): "yes" | "no" | null {
  const t = text.trim().toLowerCase().replace(/^(uh|um|er|hmm|well|jarvis)[,.\s]+/g, "").replace(/[^a-z' ]/g, " ").trim();
  if (NO.test(t)) return "no";
  if (YES.test(t)) return "yes";
  return null;
}

/** Text as it should be spoken: no markdown, code, links, emoji or think blocks. */
export function spokenText(text: string): string {
  return text
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^\s{0,3}(#{1,6}|[-*+•]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([^*_~]+?)\1/g, "$2")
    .replace(/[*_#>|~]/g, " ")
    .replace(/\p{Extended_Pictographic}️?/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Splits streamed text into speakable pieces as soon as each sentence ends. A long sentence
 * is cut at a comma so the first audio doesn't wait for it.
 */
export class SentenceSplitter {
  private buf = "";
  private inThink = false;

  push(token: string): string[] {
    this.buf += token;
    // Reasoning models think first: none of that is spoken
    if (!this.inThink && /<think>/i.test(this.buf)) this.inThink = true;
    if (this.inThink) {
      const end = this.buf.search(/<\/think>/i);
      if (end < 0) return [];
      this.buf = this.buf.slice(end + 8);
      this.inThink = false;
    }
    const out: string[] = [];
    for (;;) {
      const m = /[.!?…]+["')\]]*\s|\n+/.exec(this.buf);
      let cut = m ? m.index + m[0].length : -1;
      if (cut < 0 && this.buf.length > 140) {
        const comma = this.buf.lastIndexOf(", ", 140);
        if (comma > 40) cut = comma + 2;
      }
      if (cut < 0) break;
      const piece = spokenText(this.buf.slice(0, cut));
      this.buf = this.buf.slice(cut);
      if (/[a-z0-9]/i.test(piece)) out.push(piece);
    }
    return out;
  }

  flush(): string[] {
    if (this.inThink) return [];
    const piece = spokenText(this.buf);
    this.buf = "";
    return /[a-z0-9]/i.test(piece) ? [piece] : [];
  }
}

/** The first `max` words of a spoken text, ending at a sentence where possible. */
export function shortSpoken(text: string, max = 40): string {
  const t = spokenText(text);
  const words = t.split(" ");
  if (words.length <= max) return t;
  const cut = words.slice(0, max).join(" ");
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return end > 30 ? cut.slice(0, end + 1) : `${cut}…`;
}

/** Whisper's usual inventions on silence or noise, which aren't the user talking. */
export function isNoise(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[^a-z' ]/g, "").trim();
  return !t || /^(you|thank you|thanks|thanks for watching|thank you for watching|bye|so|uh|um|hmm|mm+|oh|ah|okay so|subtitles by .*|music)$/.test(t);
}

/** Short small talk needs no routing (saves a model call before the first word). */
export function isSmallTalk(text: string): boolean {
  const t = text.trim().toLowerCase();
  return t.split(/\s+/).length <= 5 && /^(hi|hey|hello|yo|morning|good (morning|afternoon|evening)|thanks|thank you|cheers|how are you|how's it going|what's up|you there|can you hear me|are you there|bye|goodbye|see you)\b/.test(t);
}

export type LiveEvent =
  | { type: "heard"; text: string }
  | { type: "say"; text: string; audio: string }
  | { type: "status"; text: string }
  | { type: "confirm"; text: string }
  | { type: "card"; id: string; title: string }
  | { type: "done"; text: string }
  | { type: "error"; text: string };

export interface News {
  text: string;
  audio: string;
  card?: string;
}

interface Pending {
  question: string;
  resolve: (yes: boolean) => void;
}

export class LiveSession {
  history: ChatMessage[] = [];
  pending: Pending | null = null;
  news: News[] = [];
  turn: AbortController | null = null;
  lastActive = Date.now();
  constructor(readonly id: string) {}

  remember(role: "user" | "assistant", content: string): void {
    if (!content.trim()) return;
    this.history.push({ role, content: content.slice(0, 2000) });
    if (this.history.length > 16) this.history.splice(0, this.history.length - 16);
  }

  /** Waits for the user's spoken yes or no (no after `ms`). */
  ask(question: string, ms = 60_000): Promise<boolean> {
    this.pending?.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(false), ms);
      this.pending = {
        question,
        resolve: (yes) => {
          clearTimeout(timer);
          resolve(yes);
        },
      };
    });
  }

  settle(yes: boolean): void {
    const p = this.pending;
    this.pending = null;
    p?.resolve(yes);
  }

  cancel(): void {
    this.turn?.abort();
    this.turn = null;
  }
}

/** Sessions by id; a call left alone for 4 hours is forgotten. */
export class LiveSessions {
  private all = new Map<string, LiveSession>();
  constructor(private readonly ttlMs = 4 * 3600_000) {}

  get(id: string): LiveSession {
    this.sweep();
    let s = this.all.get(id);
    if (!s) {
      s = new LiveSession(id);
      this.all.set(id, s);
    }
    s.lastActive = Date.now();
    return s;
  }

  end(id: string): void {
    const s = this.all.get(id);
    s?.cancel();
    s?.settle(false);
    this.all.delete(id);
  }

  private sweep(): void {
    const old = Date.now() - this.ttlMs;
    for (const [id, s] of this.all) if (s.lastActive < old) this.end(id);
  }
}

export interface LiveDeps {
  /** Which agent the request is for */
  route: (text: string) => Promise<AgentKey>;
  /** A streamed chat turn; returns the whole text */
  chat: (messages: ChatMessage[], signal: AbortSignal, onToken: (t: string) => void) => Promise<string>;
  /** Jarvis's tools agent; `confirm` asks the user out loud before a call that changes things */
  tools: ((request: string, confirm: (question: string) => Promise<boolean>, status: (line: string) => void, signal: AbortSignal) => Promise<string>) | null;
  /** Puts a bigger job on the board; resolves with its answer (or error) when it finishes */
  card: (request: string, agent: AgentKey) => { id: string; title: string; done: Promise<{ ok: boolean; text: string }> };
  /** Speaks a sentence: WAV as base64 */
  speak: (text: string, signal?: AbortSignal) => Promise<string>;
  /** Milliseconds of quiet before "Still on it." */
  fillerMs?: number;
}

const FILLERS = ["Still on it.", "Nearly there.", "Bear with me.", "Still working on it."];
const BACKGROUND: AgentKey[] = ["coder", "browser", "file", "security_audit"];

/**
 * One spoken turn: what the user said in, spoken sentences out through `emit`, in order.
 * Resolves when everything has been said (or the turn was cancelled).
 */
export async function liveTurn(deps: LiveDeps, session: LiveSession, text: string, emit: (e: LiveEvent) => void): Promise<void> {
  // An answer to a question Jarvis asked ("Shall I…? Yes or no?"): the turn that asked carries on
  const answer = session.pending ? answerOf(text) : null;
  if (answer) {
    session.settle(answer === "yes");
    const audio = await deps.speak(answer === "yes" ? "Okay." : "Okay, I won't.").catch(() => "");
    if (audio) emit({ type: "say", text: answer === "yes" ? "Okay." : "Okay, I won't.", audio });
    emit({ type: "done", text: "" });
    return;
  }
  session.settle(false); // anything else means no, and is a new request
  session.cancel();
  const controller = new AbortController();
  session.turn = controller;
  const signal = controller.signal;
  let spoken = Promise.resolve();
  let lastSaid = Date.now();
  let fillers = 0;
  const say = (piece: string) => {
    spoken = spoken.then(async () => {
      if (signal.aborted) return;
      try {
        const audio = await deps.speak(piece, signal);
        if (signal.aborted) return;
        lastSaid = Date.now();
        emit({ type: "say", text: piece, audio });
      } catch (e) {
        if (!signal.aborted) emit({ type: "error", text: `Couldn't speak: ${e instanceof Error ? e.message : String(e)}` });
      }
    });
  };
  const fillerMs = deps.fillerMs ?? 5000;
  const quiet = setInterval(() => {
    if (signal.aborted || fillers >= 3 || Date.now() - lastSaid < fillerMs) return;
    lastSaid = Date.now();
    say(FILLERS[fillers++ % FILLERS.length]);
  }, Math.min(500, Math.max(10, fillerMs / 3)));
  const sayAll = (whole: string) => {
    const split = new SentenceSplitter();
    [...split.push(whole), ...split.flush()].forEach(say);
  };

  try {
    session.remember("user", text);
    const agent = isSmallTalk(text) ? "planner" : await deps.route(text).catch(() => "planner" as AgentKey);
    if (signal.aborted) return;
    let reply = "";

    if (agent === "tools" && deps.tools) {
      say("On it.");
      const answer = await deps.tools(
        text,
        async (question) => {
          emit({ type: "confirm", text: question });
          say(`${question} Yes or no?`);
          await spoken;
          return session.ask(question);
        },
        (line) => emit({ type: "status", text: line }),
        signal,
      );
      if (signal.aborted) return;
      // The tools agent writes for a card: say it short
      reply = await summarize(deps, answer, signal);
      sayAll(reply);
    } else if (BACKGROUND.includes(agent)) {
      const job = deps.card(text, agent);
      emit({ type: "card", id: job.id, title: job.title });
      reply = `That's a bigger job, so I've put it on the board: ${job.title}. I'll tell you when it's done.`;
      sayAll(reply);
      job.done.then(
        async ({ ok, text: answer }) => {
          const headline = ok ? await summarize(deps, answer, new AbortController().signal) : `The card ${job.title} failed: ${shortSpoken(answer, 20)}`;
          const line = ok ? `${job.title} is done. ${headline}` : headline;
          session.news.push({ text: line, audio: await deps.speak(line).catch(() => ""), card: job.id });
          session.remember("assistant", line);
        },
        () => {},
      );
    } else {
      const split = new SentenceSplitter();
      reply = await deps.chat([{ role: "system", content: LIVE_SYSTEM }, ...session.history], signal, (t) => split.push(t).forEach(say));
      split.flush().forEach(say);
      reply = spokenText(reply);
    }

    session.remember("assistant", reply);
    await spoken;
    if (!signal.aborted) emit({ type: "done", text: reply });
  } catch (e) {
    if (!signal.aborted) {
      const msg = e instanceof Error ? e.message : String(e);
      emit({ type: "error", text: msg });
      say("Sorry, something went wrong there.");
      await spoken;
      emit({ type: "done", text: "" });
    }
  } finally {
    clearInterval(quiet);
    if (session.turn === controller) session.turn = null;
  }
}

/** A long written answer as one or two spoken sentences. */
async function summarize(deps: LiveDeps, answer: string, signal: AbortSignal): Promise<string> {
  const plain = spokenText(answer);
  if (plain.split(" ").length <= 35) return plain;
  try {
    const out = await deps.chat(
      [
        { role: "system", content: `${LIVE_SYSTEM}\nRewrite the result below as what you'd say out loud: at most two short sentences, the headline only.` },
        { role: "user", content: answer.slice(0, 6000) },
      ],
      signal,
      () => {},
    );
    return spokenText(out) || shortSpoken(plain);
  } catch {
    return shortSpoken(plain);
  }
}
