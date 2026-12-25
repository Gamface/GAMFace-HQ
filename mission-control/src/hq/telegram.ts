import { redact } from "./guard";
import { AGENT_KEYS } from "./team";

// Telegram front end. Long-polls the Bot API; only chat IDs on the allowlist
// can run tasks. Anyone else is told their chat ID once, and nothing runs.

export interface TelegramMessage {
  dir: "in" | "out";
  chatId: string;
  text: string;
  at: number;
}

export interface TelegramDeps {
  submit: (prompt: string, agent: string, chatId: string) => { taskId?: string; error?: string };
  queueText: () => string;
  log: (event: string, summary: string) => void;
  /** Answers an approval request by its short code; false when it isn't waiting any more */
  decide?: (code: string, approve: boolean, scope: "once" | "card") => boolean;
  /** The approval requests that are waiting, as text */
  pendingText?: () => string;
  /** An open Inbox question by its short code (its options, to read a button press) */
  question?: (code: string) => { question: string; options: string[] } | undefined;
  /** Answers an Inbox question; the message says what happens next */
  answerQuestion?: (code: string, answer: string) => { ok: boolean; message: string };
  /** Dismisses an Inbox question; false when it isn't open any more */
  dismissQuestion?: (code: string) => boolean;
  /** The open Inbox questions, as text */
  questionsText?: () => string;
}

/** The short code a question message or "type your answer" prompt carries, from its text. */
export function questionCodeIn(text: string | undefined): string | null {
  const all = [...(text ?? "").matchAll(/\/answer ([a-f0-9]{6})\b/g)];
  return all.length ? all[all.length - 1][1] : null;
}

const COMMANDS = ["start", "help", "status", "approvals", "approve", "deny", "questions", "answer", "dismiss"];

/** True when the text is one of the bot's commands (or /<agent> …), not just text starting with "/". */
export function isCommand(text: string): boolean {
  if (!text.startsWith("/")) return false;
  const cmd = text.slice(1).split(/\s+/)[0].split("@")[0].toLowerCase();
  return COMMANDS.includes(cmd) || (AGENT_KEYS as string[]).includes(cmd);
}

interface IncomingMessage {
  chat?: { id?: number | string };
  text?: string;
  reply_to_message?: { text?: string };
}

interface CallbackQuery {
  id: string;
  data?: string;
  message?: { message_id: number; chat?: { id?: number | string } };
}

export class TelegramBot {
  private offset = 0;
  private warned = new Set<string>();
  private token: string;
  private allowed: Set<string>;
  private deps: TelegramDeps;
  private stopped = false;
  private msgs: TelegramMessage[] = [];
  // Messages go out one at a time, so a card's answer arrives before its questions
  private outbox: Promise<unknown> = Promise.resolve();

  constructor(token: string, allowed: Set<string>, deps: TelegramDeps) {
    this.token = token;
    this.allowed = allowed;
    this.deps = deps;
  }

  private logMsg(m: TelegramMessage) {
    this.msgs.unshift(m);
    if (this.msgs.length > 200) this.msgs.length = 200;
  }

  messages(limit = 100): TelegramMessage[] {
    return this.msgs.slice(0, limit);
  }

  knownChats(): string[] {
    return [...this.allowed];
  }

  private async call(method: string, params: Record<string, unknown>, timeoutMs = 40000) {
    const res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return (await res.json()) as { ok: boolean; result?: unknown; description?: string };
  }

  /** Runs sends in order, one after another; a failed one doesn't hold up the rest. */
  private queued<T>(job: () => Promise<T>): Promise<T> {
    const run = this.outbox.then(job, job);
    this.outbox = run.catch(() => {});
    return run;
  }

  /** A Bot API call that must work: Telegram's refusals ({ok:false}) become errors. */
  private async must(method: string, params: Record<string, unknown>) {
    const out = await this.call(method, params, 20000);
    if (!out.ok) throw new Error(`Telegram refused ${method}: ${out.description ?? "unknown error"}`);
    return out;
  }

  send(chatId: string, text: string) {
    const clean = redact(text || "(empty)").text;
    this.logMsg({ dir: "out", chatId, text: clean.slice(0, 1000), at: Date.now() });
    return this.queued(async () => {
      for (let i = 0; i < clean.length; i += 4000) {
        await this.call("sendMessage", { chat_id: chatId, text: clean.slice(i, i + 4000) }, 20000);
      }
    });
  }

  /**
   * An Inbox question. With options: a button per option, "Something else…" and Dismiss.
   * Without: Telegram opens a reply box. Replying to the message (or /answer <code> …) answers it.
   */
  sendQuestion(chatId: string, text: string, code: string, options: string[]) {
    const body = redact(text).text.slice(0, 3500);
    const reply_markup = options.length
      ? {
          inline_keyboard: [
            // Buttons carry the option's number, never its text: callback data is capped at 64 bytes
            ...options.map((o, i) => [{ text: o.slice(0, 60), callback_data: `aq:${code}:${i}` }]),
            [
              { text: "✍ Something else…", callback_data: `aq:${code}:other` },
              { text: "✕ Dismiss", callback_data: `aq:${code}:dismiss` },
            ],
          ],
        }
      : { force_reply: true, input_field_placeholder: "Your answer" };
    this.logMsg({ dir: "out", chatId, text: body.slice(0, 1000), at: Date.now() });
    return this.queued(() => this.must("sendMessage", { chat_id: chatId, text: body, reply_markup }));
  }

  /** An approval request, with Approve / Deny buttons. */
  async sendApproval(chatId: string, text: string, code: string, allowCardScope: boolean) {
    const row = [{ text: "✅ Approve", callback_data: `ap:${code}:once` }];
    if (allowCardScope) row.push({ text: "✅ This card, this site", callback_data: `ap:${code}:card` });
    row.push({ text: "❌ Deny", callback_data: `ap:${code}:deny` });
    await this.call("sendMessage", { chat_id: chatId, text: redact(text).text.slice(0, 4000), reply_markup: { inline_keyboard: [row] } }, 20000);
  }

  private toast(id: string, text: string) {
    return this.call("answerCallbackQuery", { callback_query_id: id, text: text.slice(0, 190) }, 10000).catch(() => {});
  }

  private clearButtons(chatId: string, q: CallbackQuery) {
    if (!q.message) return Promise.resolve();
    return this.call("editMessageReplyMarkup", { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }, 10000).catch(() => {});
  }

  /** Answers a question and reports what happens next. */
  private async answer(chatId: string, code: string, answer: string) {
    const out = this.deps.answerQuestion?.(code, answer) ?? { ok: false, message: "Questions can't be answered here." };
    this.deps.log("question", `${code}: ${out.ok ? "answered" : "not answered"}`);
    await this.send(chatId, out.message);
    return out.ok;
  }

  /** A button press on an approval or question message. Only allowed chats count. */
  async handleCallback(q: CallbackQuery) {
    const chatId = String(q.message?.chat?.id ?? "");
    if (!this.allowed.has(chatId)) {
      await this.toast(q.id, "Not allowed");
      return;
    }
    const ask = /^aq:([a-f0-9]{6}):(\d{1,2}|other|dismiss)$/.exec(q.data ?? "");
    if (ask) return this.handleQuestionButton(q, chatId, ask[1], ask[2]);
    const m = /^ap:([a-f0-9]{6}):(once|card|deny)$/.exec(q.data ?? "");
    if (!m || !this.deps.decide) {
      await this.toast(q.id, "Not allowed");
      return;
    }
    const ok = this.deps.decide(m[1], m[2] !== "deny", m[2] === "card" ? "card" : "once");
    const result = !ok ? "That request isn't waiting any more." : m[2] === "deny" ? "Denied." : "Approved.";
    await this.call("answerCallbackQuery", { callback_query_id: q.id, text: result }, 10000).catch(() => {});
    if (q.message) await this.call("editMessageReplyMarkup", { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }, 10000).catch(() => {});
    await this.send(chatId, `${result}${ok ? ` (${m[1]})` : ""}`);
    this.deps.log("approval", `${m[2]} ${m[1]}: ${ok ? "done" : "not waiting"}`);
  }

  private async handleQuestionButton(q: CallbackQuery, chatId: string, code: string, pick: string) {
    const open = this.deps.question?.(code);
    if (!open) {
      await this.toast(q.id, "That question isn't waiting any more.");
      await this.clearButtons(chatId, q);
      return;
    }
    if (pick === "other") {
      // The question stays open and its buttons stay; the reply box carries the code
      await this.toast(q.id, "Type your answer");
      await this.queued(() =>
        this.must("sendMessage", {
          chat_id: chatId,
          text: `Your answer to “${open.question.slice(0, 300)}” (reply to this message, or /answer ${code} …)`,
          reply_markup: { force_reply: true, input_field_placeholder: "Your answer" },
        }),
      ).catch((e) => this.deps.log("error", String(e)));
      return;
    }
    if (pick === "dismiss") {
      const ok = this.deps.dismissQuestion?.(code) ?? false;
      await this.toast(q.id, ok ? "Dismissed." : "That question isn't waiting any more.");
      await this.clearButtons(chatId, q);
      this.deps.log("question", `${code}: ${ok ? "dismissed" : "not open"}`);
      return;
    }
    const option = open.options[Number(pick)];
    if (option === undefined) {
      await this.toast(q.id, "That option isn't there any more.");
      return;
    }
    await this.toast(q.id, `Answered: ${option}`);
    if (await this.answer(chatId, code, option)) await this.clearButtons(chatId, q);
  }

  async handle(message: IncomingMessage) {
    const chatId = String(message.chat?.id ?? "");
    let text = (message.text ?? "").trim();
    if (!chatId || !text) return;
    if (!this.allowed.has(chatId)) {
      if (!this.warned.has(chatId)) {
        this.warned.add(chatId);
        await this.send(chatId, `Not authorised. Your chat ID is ${chatId}; add it to TELEGRAM_ALLOWED_CHAT_IDS to use this bot.`);
        this.deps.log("rejected", `unknown chat ${chatId}`);
      }
      return;
    }
    this.logMsg({ dir: "in", chatId, text: text.slice(0, 1000), at: Date.now() });
    // A reply to a question (or to its "type your answer" prompt) answers it, even one that
    // starts with "/" like a path; only a real command typed as a reply runs as the command
    const repliedCode = isCommand(text) ? null : questionCodeIn(message.reply_to_message?.text);
    if (repliedCode) {
      if (!this.deps.question?.(repliedCode)) return this.send(chatId, "That question isn't waiting any more, so your reply wasn't used. Send it again (not as a reply) to start a new task.");
      return void (await this.answer(chatId, repliedCode, text));
    }
    let agent = "auto";
    if (text.startsWith("/")) {
      const [cmdRaw, ...rest] = text.slice(1).split(/\s+/);
      const cmd = cmdRaw.split("@")[0].toLowerCase();
      if (cmd === "start" || cmd === "help") {
        return this.send(
          chatId,
          `Send any task and it is routed automatically. Pick an agent with /<agent> <task>: ${AGENT_KEYS.map((k) => "/" + k).join(" ")}. /status shows the queue; /approvals lists actions waiting for your OK (/approve <code>, /deny <code>). /questions lists agents' questions: tap an option, reply to the question, or /answer <code> <your answer> (/dismiss <code> drops one).`,
        );
      }
      if (cmd === "questions") return this.send(chatId, this.deps.questionsText?.() || "No questions are waiting.");
      if (cmd === "answer" || cmd === "dismiss") {
        const code = (rest[0] ?? "").toLowerCase();
        const answer = rest.slice(1).join(" ").trim();
        // Never falls through to a new task, however it's written
        if (!/^[a-f0-9]{6}$/.test(code) || (cmd === "answer" && !answer))
          return this.send(chatId, cmd === "answer" ? "Use /answer <code> <your answer>; /questions lists what's waiting." : "Use /dismiss <code>; /questions lists what's waiting.");
        if (cmd === "dismiss") {
          const ok = this.deps.dismissQuestion?.(code) ?? false;
          this.deps.log("question", `${code}: ${ok ? "dismissed" : "not open"}`);
          return this.send(chatId, ok ? `Dismissed (${code}).` : "That question isn't waiting any more.");
        }
        return void (await this.answer(chatId, code, answer));
      }
      if (cmd === "status") return this.send(chatId, this.deps.queueText());
      if (cmd === "approvals") return this.send(chatId, this.deps.pendingText?.() || "Nothing is waiting for approval.");
      if ((cmd === "approve" || cmd === "deny") && this.deps.decide) {
        const code = (rest[0] ?? "").toLowerCase();
        if (!/^[a-f0-9]{6}$/.test(code)) return this.send(chatId, `Use /${cmd} <code>; /approvals lists what's waiting.`);
        const ok = this.deps.decide(code, cmd === "approve", "once");
        this.deps.log("approval", `${cmd} ${code}: ${ok ? "done" : "not waiting"}`);
        return this.send(chatId, ok ? `${cmd === "approve" ? "Approved" : "Denied"} (${code}).` : "That request isn't waiting any more.");
      }
      if ((AGENT_KEYS as string[]).includes(cmd) && rest.length) {
        agent = cmd;
        text = rest.join(" ");
      }
    }
    const result = this.deps.submit(text, agent, chatId);
    await this.send(chatId, result.error ? `Not queued: ${result.error}` : `Queued (${result.taskId?.slice(0, 8)}).`);
  }

  async pollForever() {
    while (!this.stopped) {
      try {
        const data = await this.call("getUpdates", { offset: this.offset, timeout: 30, allowed_updates: ["message", "callback_query"] });
        const updates = (Array.isArray(data.result) ? data.result : []) as { update_id: number; message?: IncomingMessage; callback_query?: CallbackQuery }[];
        for (const u of updates) {
          this.offset = u.update_id + 1;
          if (u.message) await this.handle(u.message);
          if (u.callback_query) await this.handleCallback(u.callback_query);
        }
      } catch (error) {
        this.deps.log("error", error instanceof Error ? error.message : String(error));
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  start() {
    void this.pollForever();
  }

  stop() {
    this.stopped = true;
  }
}
