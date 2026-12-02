// Amazon KDP paperback files: an interior whose inside (gutter) margin matches its page
// count, a full cover (back, spine and front with bleed, sized from the page count and
// paper), and a listing kit (description, keywords, categories). The numbers follow KDP's
// published paperback rules; KDP's previewer still has the final word, so check the
// files there before publishing.

import type { ChatMessage } from "./ollama";
import { xmlEsc } from "./epub";

export type Paper = "white" | "cream" | "color";

/** Inches of spine per page */
export const SPINE_PER_PAGE: Record<Paper, number> = { white: 0.002252, cream: 0.0025, color: 0.002347 };
export const BLEED = 0.125;
export const MIN_PAGES = 24;
export const MAX_PAGES = 828;
/** Books with fewer pages can't have text on the spine */
export const SPINE_TEXT_MIN_PAGES = 80;

/** Trim sizes in inches: [width, height] */
export const TRIM_INCHES = {
  "5x8": [5, 8],
  "5.5x8.5": [5.5, 8.5],
  "6x9": [6, 9],
  a5: [5.83, 8.27],
  "8x10": [8, 10],
  "8.5x8.5": [8.5, 8.5],
  "8.5x11": [8.5, 11],
  letter: [8.5, 11],
} as const;
export type KdpTrim = keyof typeof TRIM_INCHES;

/** KDP's minimum inside margin for a page count. */
export function gutterFor(pages: number): number {
  if (pages <= 150) return 0.375;
  if (pages <= 300) return 0.5;
  if (pages <= 500) return 0.625;
  if (pages <= 700) return 0.75;
  return 0.875;
}

export interface CoverSpec {
  /** Full cover, bleed included */
  width: number;
  height: number;
  spine: number;
  trim: [number, number];
  spineText: boolean;
  /** At 300 dpi, for anyone making the cover elsewhere */
  pixels: [number, number];
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;

export function coverSpec(trim: KdpTrim, pages: number, paper: Paper): CoverSpec {
  const [w, h] = TRIM_INCHES[trim];
  const spine = r3(Math.max(pages, MIN_PAGES) * SPINE_PER_PAGE[paper]);
  const width = r3(BLEED + w + spine + w + BLEED);
  const height = r3(BLEED + h + BLEED);
  return { width, height, spine, trim: [w, h], spineText: pages >= SPINE_TEXT_MIN_PAGES, pixels: [Math.round(width * 300), Math.round(height * 300)] };
}

/** Page CSS for a KDP interior: mirrored margins with the gutter on the inside. With bleed, pages are 0.125 in wider and 0.25 in taller. */
export function interiorPageCss(trim: KdpTrim, pages: number, opts: { bleed?: boolean; top?: number; bottom?: number; outside?: number } = {}): string {
  const [w, h] = TRIM_INCHES[trim];
  const gutter = gutterFor(pages);
  if (opts.bleed) {
    // Full-bleed pages are laid out by the page itself; the page box has no margin
    return `@page { size: ${r3(w + BLEED)}in ${r3(h + 2 * BLEED)}in; margin: 0; }`;
  }
  const outside = Math.max(opts.outside ?? 0.5, 0.25);
  const top = opts.top ?? 0.65;
  const bottom = opts.bottom ?? 0.75;
  return (
    `@page { size: ${w}in ${h}in; margin: ${top}in ${outside}in ${bottom}in ${gutter}in; }` +
    `@page :right { margin-left: ${gutter}in; margin-right: ${outside}in; }` +
    `@page :left { margin-left: ${outside}in; margin-right: ${gutter}in; }`
  );
}

// --- Cover --------------------------------------------------------------------------------

export interface CoverInput {
  title: string;
  subtitle?: string;
  author: string;
  /** The tagline at the top of the back cover; without one the title goes there */
  tagline?: string;
  /** Back cover text */
  blurb: string;
  /** A data: URI for the front picture */
  image?: string;
  /** The cover's colours (back, spine, title band); else picked from the title */
  palette?: { bg: string; fg: string; accent: string };
  /** The front picture is a finished cover with its own title and author: print it as it is */
  finished?: boolean;
}

/** Width and height of a PNG, JPEG, GIF or WebP, read from its header. */
export function imageSize(buf: Buffer): [number, number] | null {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  if (buf.length > 10 && buf.toString("ascii", 0, 3) === "GIF") return [buf.readUInt16LE(6), buf.readUInt16LE(8)];
  if (buf.length > 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const kind = buf.toString("ascii", 12, 16);
    if (kind === "VP8 ") return [buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff];
    if (kind === "VP8L") {
      const b = buf.readUInt32LE(21);
      return [(b & 0x3fff) + 1, ((b >> 14) & 0x3fff) + 1];
    }
    if (kind === "VP8X") return [1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3)];
    return null;
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      // SOF0..SOF15, except DHT (C4), JPG (C8) and DAC (CC)
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)];
      i += 2 + len;
    }
  }
  return null;
}

/** The front panel (trim + bleed) in pixels at 300 dpi, and how many dpi a picture gives it. */
export function frontDpi(spec: CoverSpec, size: [number, number]): { dpi: number; need: [number, number] } {
  const [w, h] = spec.trim;
  const panelW = w + BLEED;
  const panelH = h + 2 * BLEED;
  // The picture covers the panel (object-fit: cover), so the tighter side decides
  const cover = Math.max(panelW / size[0], panelH / size[1]); // inches per pixel once it covers the panel
  return { dpi: Math.floor(1 / cover), need: [Math.ceil(panelW * 300), Math.ceil(panelH * 300)] };
}

const HEX = /^#[0-9a-fA-F]{6}$/;
/** Cover colours from what a person or Jarvis sent: #rgb widened, names refused. */
export function cleanPalette(v: unknown): { bg: string; fg: string; accent: string } | null | "invalid" {
  if (v === null || (Array.isArray(v) && v.length === 0)) return null;
  const list = Array.isArray(v) ? v : v && typeof v === "object" ? [(v as Record<string, unknown>).bg, (v as Record<string, unknown>).accent, (v as Record<string, unknown>).fg] : null;
  if (!list || list.length !== 3) return "invalid";
  const out = list.map((c) => {
    const s = String(c ?? "").trim();
    const short = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/.exec(s);
    return short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase() : HEX.test(s) ? s.toLowerCase() : null;
  });
  if (out.some((c) => !c)) return "invalid";
  return { bg: out[0]!, accent: out[1]!, fg: out[2]! };
}

const PALETTES = [
  { bg: "#1f2a44", fg: "#f5efe0", accent: "#d9a441" },
  { bg: "#2d3a2e", fg: "#f2f0e6", accent: "#c9b26b" },
  { bg: "#5b1f2a", fg: "#fbf3ea", accent: "#e8b86d" },
  { bg: "#f3ead8", fg: "#2b2b2b", accent: "#a6452b" },
  { bg: "#123c4a", fg: "#eef6f5", accent: "#7fc8c2" },
];

/** A palette chosen from the title, so a book keeps its colours between prints. */
export function paletteFor(title: string) {
  let h = 0;
  for (const ch of title) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTES[h % PALETTES.length];
}

/**
 * The full paperback cover as one page: back on the left, spine, front on the right,
 * with bleed all round. The barcode area on the back is left clear (KDP prints the
 * barcode there). Text stays 0.25 in inside the trim.
 */
export function coverHtml(spec: CoverSpec, c: CoverInput): string {
  const [w, h] = spec.trim;
  const p = c.palette ?? paletteFor(c.title);
  const safe = 0.375;
  const backLeft = BLEED;
  const spineLeft = BLEED + w;
  const frontLeft = BLEED + w + spec.spine;
  const titleSize = c.title.length > 40 ? 26 : c.title.length > 22 ? 32 : 40;
  const front = c.image && c.finished
    ? `<div class="front" style="left:${frontLeft}in;width:${w + BLEED}in"><img src="${xmlEsc(c.image)}" alt=""></div>`
    : c.image
    ? `<div class="front" style="left:${frontLeft}in;width:${w + BLEED}in"><img src="${xmlEsc(c.image)}" alt="">` +
      `<div class="band top"><h1 style="font-size:${titleSize}pt">${xmlEsc(c.title)}</h1>${c.subtitle ? `<p class="sub">${xmlEsc(c.subtitle)}</p>` : ""}</div>` +
      `<div class="band bottom"><p class="author">${xmlEsc(c.author)}</p></div></div>`
    : `<div class="front plain" style="left:${frontLeft}in;width:${w + BLEED}in">` +
      `<div class="inner" style="padding:${safe + 0.6}in ${safe + BLEED}in ${safe + 0.6}in ${safe}in"><div class="rule"></div><h1 style="font-size:${titleSize}pt">${xmlEsc(c.title)}</h1>` +
      `${c.subtitle ? `<p class="sub">${xmlEsc(c.subtitle)}</p>` : ""}<div class="rule"></div><p class="author">${xmlEsc(c.author)}</p></div></div>`;
  const spineText = spec.spineText
    ? `<div class="spine-text" style="width:${h - 0.5}in;font-size:${Math.min(14, Math.max(7, spec.spine * 72 * 0.45))}pt">${xmlEsc(c.title)}<span> · ${xmlEsc(c.author)}</span></div>`
    : "";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
@page { size: ${spec.width}in ${spec.height}in; margin: 0; }
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { width: ${spec.width}in; height: ${spec.height}in; }
body { position: relative; background: ${p.bg}; color: ${p.fg}; font-family: Georgia, "Times New Roman", serif; overflow: hidden; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.back, .front, .spine { position: absolute; top: 0; height: ${spec.height}in; }
.back { left: 0; width: ${w + BLEED}in; padding: ${BLEED + safe + 0.3}in ${safe}in ${BLEED + safe}in ${backLeft + safe}in; }
.back h2 { font-size: 15pt; margin-bottom: 0.18in; color: ${p.accent}; font-weight: normal; letter-spacing: 0.04em; }
.back h2.tagline { font-style: italic; font-size: 16pt; line-height: 1.3; letter-spacing: 0.01em; }
.back p { font-size: 10.5pt; line-height: 1.5; margin-bottom: 0.12in; }
.barcode { position: absolute; right: ${0.25}in; bottom: ${BLEED + 0.25}in; width: 2in; height: 1.2in; background: #fff; }
.spine { left: ${spineLeft}in; width: ${spec.spine}in; background: ${p.accent}; display: flex; align-items: center; justify-content: center; }
.spine-text { transform: rotate(90deg); white-space: nowrap; text-align: center; color: ${p.bg}; font-weight: bold; letter-spacing: 0.05em; overflow: hidden; }
.spine-text span { font-weight: normal; }
.front { overflow: hidden; }
.front img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.band { position: absolute; left: 0; right: ${BLEED}in; padding: 0.3in ${safe}in; text-align: center; background: rgba(0,0,0,0.38); color: #fff; }
.band.top { top: ${BLEED}in; padding-top: ${safe}in; }
.band.bottom { bottom: ${BLEED}in; padding-bottom: ${safe}in; }
.front h1 { font-weight: normal; line-height: 1.15; }
.front .sub { font-style: italic; font-size: 13pt; margin-top: 0.12in; }
.front .author { font-size: 15pt; letter-spacing: 0.08em; text-transform: uppercase; }
.plain .inner { position: absolute; inset: ${BLEED}in 0; display: flex; flex-direction: column; justify-content: center; text-align: center; gap: 0.25in; }
.plain .rule { height: 2px; background: ${p.accent}; width: 40%; margin: 0 auto; }
.plain .author { margin-top: 0.6in; color: ${p.accent}; }
</style></head><body>
<div class="back"><h2${c.tagline?.trim() ? ' class="tagline"' : ""}>${xmlEsc(c.tagline?.trim() || c.title)}</h2>${c.blurb
    .split(/\n{2,}/)
    .filter(Boolean)
    .map((x) => `<p>${xmlEsc(x.trim())}</p>`)
    .join("")}<div class="barcode"></div></div>
<div class="spine">${spineText}</div>
${front}
</body></html>`;
}

// --- Listing kit ------------------------------------------------------------------------

export interface Listing {
  /** For the KDP description box: simple HTML (<p>, <b>, <i>, <ul>, <li>) */
  description: string;
  /** One short line for the top of the back cover (missing on listings made before it was required) */
  tagline?: string;
  /** The back-cover blurb, plain */
  backCover: string;
  /** Up to 7 keyword phrases */
  keywords: string[];
  /** Suggested browse categories, like "Fiction › Mystery › Cozy" */
  categories: string[];
  subtitle?: string;
  /** Children's books */
  ageRange?: string;
  at: number;
}

export function listingPrompt(book: { title: string; subtitle?: string; kind: string; play?: { format: string }; brief: string; genre: string; audience: string; bible: string; chapters: { title: string }[] }): ChatMessage[] {
  const kind = book.kind === "novel" ? "novel" : book.kind === "play" ? (book.play?.format === "screen" ? "screenplay" : "stage play") : book.kind === "picture" ? "children's picture book" : book.kind === "puzzle" ? "puzzle book" : "nonfiction book";
  return [
    { role: "system", content: "You write Amazon book listings that sell honestly: specific, benefit-led, no hype words like 'masterpiece', no made-up reviews, awards or bestseller claims. Reply with JSON only." },
    {
      role: "user",
      content:
        `A ${kind}: ${book.title || "untitled"}${book.subtitle ? ` — ${book.subtitle}` : ""}\nBrief: ${book.brief}\n` +
        (book.genre ? `Genre/topic: ${book.genre}\n` : "") +
        (book.audience ? `Audience: ${book.audience}\n` : "") +
        `Plan:\n${book.bible.slice(0, 3000)}\nChapters: ${book.chapters.map((c) => c.title).join("; ").slice(0, 1500)}\n\n` +
        `Write the listing as {"description": "150–300 words of simple HTML using only <p>, <b>, <i>, <ul>, <li>: a hook, what the reader gets, who it's for${book.kind === "novel" || book.kind === "play" ? " (no spoilers past the first act)" : ""}", ` +
        `"tagline": "one line of at most 15 words for the top of the back cover that teases the book rather than summarising it", ` +
        `"backCover": "the back-cover blurb: 80–130 words of plain text, not a synopsis${book.kind === "novel" || book.kind === "play" || book.kind === "picture" ? "; like a trailer: the hook, the stakes and the question the reader will want answered" : "; the problem or question, then plainly what the reader will gain"}", "keywords": ["7 search phrases a buyer would type, 2–5 words each, not repeating the title or using other authors' names or 'free'/'bestseller'"], ` +
        `"categories": ["3 Amazon browse paths like Fiction › Mystery › Cozy"], "subtitle": "a searchable subtitle if the book has none, else empty"${book.kind === "picture" ? ', "ageRange": "e.g. 3–6"' : ""}}`,
    },
  ];
}

const ALLOWED = /^(p|b|i|em|strong|ul|ol|li|br|h4|h5|h6)$/i;

/** Keeps only the HTML KDP accepts in descriptions. Exported for tests. */
export function cleanDescription(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/?([a-z0-9]+)[^>]*>/gi, (m, tag: string) => (ALLOWED.test(tag) ? m.replace(/\s[^>]*?(\/?)>$/, "$1>") : ""))
    .trim()
    .slice(0, 4000);
}

export function parseListing(json: Record<string, unknown>): Listing | { error: string } {
  const s = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const description = cleanDescription(s(json.description, 6000));
  if (description.replace(/<[^>]+>/g, "").length < 80) return { error: "The listing had no usable description" };
  // Every back cover needs at least a tagline and a blurb
  const tagline = s(json.tagline, 200).replace(/^["“”']+|["“”']+$/g, "").trim();
  if (!tagline) return { error: "The listing had no back-cover tagline" };
  const backCover = s(json.backCover, 1500);
  if (backCover.split(/\s+/).filter(Boolean).length < 30) return { error: "The listing had no usable back-cover blurb" };
  const keywords = (Array.isArray(json.keywords) ? json.keywords : [])
    .map((k) => s(k, 50).replace(/["“”]/g, ""))
    .filter((k) => k && !/\b(free|bestsell(er|ing)|kindle unlimited|new release)\b/i.test(k))
    .slice(0, 7);
  return {
    description,
    tagline,
    backCover,
    keywords,
    categories: (Array.isArray(json.categories) ? json.categories : []).map((c) => s(c, 150)).filter(Boolean).slice(0, 3),
    subtitle: s(json.subtitle, 200) || undefined,
    ageRange: s(json.ageRange, 20) || undefined,
    at: Date.now(),
  };
}

// --- The Kindle / ebook cover (1600 x 2560 px, KDP's recommended size) ------------------

export const EBOOK_COVER = { width: 1600, height: 2560 };

/** Words in lines of at most `max` characters (a long word gets a line of its own). */
export function wrapWords(text: string, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const w of text.split(/\s+/).filter(Boolean)) {
    if (line && (line + " " + w).length > max) {
      lines.push(line);
      line = w;
    } else line = line ? `${line} ${w}` : w;
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * The ebook cover as a self-contained SVG (rendered by the studio's Inkscape): the cover
 * picture filling the frame with the title and author over it, the picture as it is when it's
 * a finished cover, or a typographic cover in the book's colours when there's no picture.
 */
export function ebookCoverSvg(c: CoverInput & { serif?: boolean }): string {
  const { width: W, height: H } = EBOOK_COVER;
  const p = c.palette ?? paletteFor(c.title);
  const font = c.serif ? "'DejaVu Serif', Georgia, serif" : "Inter, 'DejaVu Sans', sans-serif";
  const size = c.title.length > 40 ? 120 : c.title.length > 22 ? 150 : 190;
  const lines = wrapWords(c.title, Math.max(8, Math.floor((W * 0.84) / (size * 0.56)))).slice(0, 5);
  const text = (y: number, fill: string, shadow: boolean) =>
    lines.map((l, i) => `<text x="${W / 2}" y="${y + i * size * 1.08}" text-anchor="middle" font-family="${font}" font-size="${size}" font-weight="700" fill="${fill}"${shadow ? ' filter="url(#sh)"' : ""}>${xmlEsc(l)}</text>`).join("");
  const sub = (y: number, fill: string, shadow: boolean) =>
    c.subtitle ? `<text x="${W / 2}" y="${y}" text-anchor="middle" font-family="${font}" font-size="64" font-style="italic" fill="${fill}"${shadow ? ' filter="url(#sh)"' : ""}>${xmlEsc(c.subtitle.slice(0, 80))}</text>` : "";
  const author = (fill: string, shadow: boolean) =>
    `<text x="${W / 2}" y="${H - 170}" text-anchor="middle" font-family="${font}" font-size="84" letter-spacing="6" fill="${fill}"${shadow ? ' filter="url(#sh)"' : ""}>${xmlEsc(c.author.toUpperCase())}</text>`;
  const defs =
    `<defs><filter id="sh" x="-10%" y="-20%" width="120%" height="140%"><feGaussianBlur in="SourceAlpha" stdDeviation="8"/><feOffset dy="4"/><feComponentTransfer><feFuncA type="linear" slope="0.75"/></feComponentTransfer><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>` +
    `<linearGradient id="fade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0.6"/><stop offset="0.35" stop-color="#000" stop-opacity="0"/><stop offset="0.7" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.65"/></linearGradient></defs>`;
  const open = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${defs}<rect width="${W}" height="${H}" fill="${p.bg}"/>`;
  if (c.image) {
    const pic = `<image x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="xMidYMid slice" xlink:href="${xmlEsc(c.image)}"/>`;
    if (c.finished) return `${open}${pic}</svg>`;
    // Over a picture the words are white with a shadow, whatever the book's colours (they're for the plain parts)
    return `${open}${pic}<rect width="${W}" height="${H}" fill="url(#fade)"/>${text(330, "#ffffff", true)}${sub(330 + lines.length * size * 1.08 + 30, "#ffffff", true)}${author("#ffffff", true)}</svg>`;
  }
  const top = Math.round(H * 0.36 - (lines.length * size * 1.08) / 2);
  return (
    `${open}<rect x="${W * 0.12}" y="${top - size - 40}" width="${W * 0.76}" height="10" fill="${p.accent}"/>` +
    `${text(top, p.fg, false)}${sub(top + lines.length * size * 1.08 + 20, p.accent, false)}` +
    `<rect x="${W * 0.12}" y="${top + lines.length * size * 1.08 + (c.subtitle ? 110 : 30)}" width="${W * 0.76}" height="10" fill="${p.accent}"/>${author(p.fg, false)}</svg>`
  );
}
