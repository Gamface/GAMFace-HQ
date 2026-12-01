"""Audiobooks: a book (TXT, Markdown, HTML, EPUB, PDF or Word) read aloud by Kokoro in the voice
service, one MP3 per chapter with audiobook tags, and a playlist.

  read_book(path)   -> Book: title, author and chapters found in the file
  from_text(text)   -> Book from pasted text (chapters from "Chapter 1" / "# Heading" lines)
  run(params, ...)  -> the studio job: speaks each chapter and encodes it

Chapters come from the book's own structure where it has one (EPUB spine, Word heading styles,
PDF bookmarks), else from heading lines in the text. A long book with no headings is cut into
parts of about PART_WORDS words at paragraph breaks."""

from __future__ import annotations

import base64
import html
import json
import re
import shutil
import subprocess
import tempfile
import urllib.error
import urllib.request
import wave
import zipfile
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path
from xml.etree import ElementTree as ET

from .store import slug

BOOK_EXT = {".txt", ".md", ".markdown", ".html", ".htm", ".xhtml", ".epub", ".pdf", ".docx"}
MAX_TEXT = 3_000_000  # pasted text, characters (a long novel is about 1M)
CHUNK = 1500  # characters per request to the voice service (it takes up to 6000)
PART_WORDS = 5000  # parts for books without headings
WORDS_PER_MINUTE = 155  # Kokoro at speed 1.0, roughly
MIN_CHAPTER = 200  # characters; shorter EPUB sections (cover, title page) are dropped
SAMPLE_RATE = 24000

HEADING_LINE = re.compile(
    r"^(?:#{1,3}\s+.+|(?:chapter|part|book|prologue|epilogue|introduction|preface|foreword|afterword|appendix|interlude)\b[^\n]{0,70})$",
    re.I,
)


@dataclass
class Chapter:
    title: str
    text: str

    @property
    def words(self) -> int:
        return len(self.text.split())


@dataclass
class Book:
    title: str = ""
    author: str = ""
    chapters: list[Chapter] = field(default_factory=list)

    def summary(self, speed: float = 1.0) -> dict:
        return {
            "title": self.title,
            "author": self.author,
            "words": sum(c.words for c in self.chapters),
            "minutes": round(sum(c.words for c in self.chapters) / WORDS_PER_MINUTE / max(speed, 0.5)),
            "chapters": [{"index": i, "title": c.title, "words": c.words, "minutes": max(1, round(c.words / WORDS_PER_MINUTE / max(speed, 0.5)))} for i, c in enumerate(self.chapters)],
        }


# --- cleaning text for speech --------------------------------------------------------------


def clean(text: str) -> str:
    """Text as it should be read: no page numbers, footnote marks, URLs or markup leftovers."""
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("­", "").replace("﻿", "")
    text = re.sub(r"(\w)-\n(\w)", r"\1\2", text)  # words hyphenated across lines
    text = re.sub(r"(?m)^\s*(?:page\s+)?\d{1,4}\s*$", "", text, flags=re.I)  # page numbers
    text = re.sub(r"\[\d{1,3}\]", "", text)  # footnote marks
    text = re.sub(r"https?://\S+|www\.\S+", "", text)
    text = re.sub(r"[*_]{1,3}(\S[^*_\n]*?)[*_]{1,3}", r"\1", text)  # markdown emphasis
    text = re.sub(r"(?m)^\s*[-*+]\s+", "", text)  # list bullets
    text = re.sub(r"[ \t]+", " ", text)
    return text.strip()


def paragraphs(text: str) -> list[str]:
    """Paragraphs, with hard-wrapped lines joined back together. Text with no blank lines at all
    (most PDFs, some TXT) keeps a break after a line that ends a sentence and is short."""
    text = clean(text)
    if not text:
        return []
    if "\n\n" in text:
        blocks = re.split(r"\n\s*\n", text)
        return [p for p in (" ".join(b.split()) for b in blocks) if p]
    lines = [ln.strip() for ln in text.split("\n") if ln.strip()]
    if not lines:
        return []
    typical = sorted(len(ln) for ln in lines)[len(lines) // 2]
    out, cur = [], []
    for ln in lines:
        cur.append(ln)
        if re.search(r"[.!?…\"'”’)]$", ln) and len(ln) < typical * 0.8:
            out.append(" ".join(cur))
            cur = []
    if cur:
        out.append(" ".join(cur))
    return out


def chunks(text: str, size: int = CHUNK) -> list[str]:
    """Pieces of at most `size` characters, cut at paragraph, then sentence, then word breaks."""
    out: list[str] = []
    for para in paragraphs(text) if "\n" in text else [" ".join(text.split())]:
        if len(para) <= size:
            out.append(para)
            continue
        cur = ""
        for sent in re.split(r"(?<=[.!?…])\s+", para):
            while len(sent) > size:  # a run-on sentence: cut at a word break
                cut = sent.rfind(" ", 0, size)
                cut = cut if cut > size // 2 else size
                if cur:
                    out.append(cur)
                    cur = ""
                out.append(sent[:cut].strip())
                sent = sent[cut:].strip()
            if len(cur) + len(sent) + 1 > size and cur:
                out.append(cur)
                cur = sent
            else:
                cur = f"{cur} {sent}".strip()
        if cur:
            out.append(cur)
    # Merge short neighbours so the voice service gets fewer, fuller requests
    merged: list[str] = []
    for piece in out:
        if merged and len(merged[-1]) + len(piece) + 2 <= size:
            merged[-1] = f"{merged[-1]}\n\n{piece}"
        else:
            merged.append(piece)
    return [m for m in merged if re.search(r"\w", m)]


# --- finding chapters ---------------------------------------------------------------------


def _heading_text(line: str) -> str:
    return re.sub(r"^#{1,3}\s+", "", line).strip().rstrip(".:")


def split_by_headings(text: str) -> list[Chapter]:
    """Chapters from heading lines ("Chapter 3", "PROLOGUE", "# Title"). A short line after
    "Chapter 3" is taken as its name ("Chapter 3: The Storm")."""
    lines = text.replace("\r\n", "\n").split("\n")
    marks = [i for i, ln in enumerate(lines) if HEADING_LINE.match(ln.strip()) and len(ln.strip()) <= 80]
    if len(marks) < 2:
        return []
    chapters = []
    pre = "\n".join(lines[: marks[0]]).strip()
    if len(pre) >= MIN_CHAPTER:
        chapters.append(Chapter("Opening", pre))
    for n, start in enumerate(marks):
        end = marks[n + 1] if n + 1 < len(marks) else len(lines)
        title = _heading_text(lines[start].strip())
        body = lines[start + 1 : end]
        # "Chapter 3" then a short name line
        while body and not body[0].strip():
            body = body[1:]
        if body and re.fullmatch(r"(?:chapter|part|book)\s+[\w\-]+", title, re.I) and 0 < len(body[0].strip()) <= 60 and not re.search(r"[.!?,;]$", body[0].strip()):
            title = f"{title}: {body[0].strip()}"
            body = body[1:]
        chapters.append(Chapter(title[:120], "\n".join(body).strip()))
    return [c for c in chapters if c.text.strip()]


def split_into_parts(text: str, words: int = PART_WORDS) -> list[Chapter]:
    paras = paragraphs(text)
    parts, cur, count = [], [], 0
    for p in paras:
        cur.append(p)
        count += len(p.split())
        if count >= words:
            parts.append(cur)
            cur, count = [], 0
    if cur:
        if parts and count < words // 4:
            parts[-1].extend(cur)  # a tiny tail joins the last part
        else:
            parts.append(cur)
    if len(parts) <= 1:
        return [Chapter("Full text", "\n\n".join(paras))] if paras else []
    return [Chapter(f"Part {i + 1}", "\n\n".join(ps)) for i, ps in enumerate(parts)]


def chapters_from_text(text: str) -> list[Chapter]:
    return split_by_headings(text) or split_into_parts(text)


def from_text(text: str, title: str = "") -> Book:
    text = str(text or "")[:MAX_TEXT]
    m = re.match(r"\s*#\s+(.+)\n", text)
    return Book(title=title or (m.group(1).strip() if m else ""), chapters=chapters_from_text(text))


# --- file formats -------------------------------------------------------------------------


class _HtmlText(HTMLParser):
    """Text of an HTML page with blank lines between blocks; headings collected separately."""

    BLOCK = {"p", "div", "br", "li", "tr", "section", "article", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "pre", "dd", "dt"}
    SKIP = {"script", "style", "head", "nav", "aside", "sup", "rt"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.headings: list[tuple[int, str]] = []
        self.title = ""
        self._skip = 0
        self._in_title = False
        self._heading: tuple[int, list[str]] | None = None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in self.SKIP or "noteref" in (a.get("epub:type") or "") or a.get("hidden") is not None:
            self._skip += 1
            return
        if tag == "title":
            self._in_title = True
        if tag in self.BLOCK:
            self.parts.append("\n\n")
        if re.fullmatch(r"h[1-6]", tag):
            self._heading = (int(tag[1]), [])

    def handle_endtag(self, tag):
        if tag in self.SKIP:
            self._skip = max(0, self._skip - 1)
            return
        if tag == "title":
            self._in_title = False
        if self._heading and re.fullmatch(r"h[1-6]", tag):
            text = " ".join("".join(self._heading[1]).split())
            if text:
                self.headings.append((self._heading[0], text))
            self._heading = None
        if tag in self.BLOCK:
            self.parts.append("\n\n")

    def handle_data(self, data):
        if self._in_title:
            self.title += data
            return
        if self._skip:
            return
        self.parts.append(data)
        if self._heading:
            self._heading[1].append(data)

    def text(self) -> str:
        return re.sub(r"\n{3,}", "\n\n", "".join(self.parts)).strip()


def _html(raw: str) -> _HtmlText:
    p = _HtmlText()
    p.feed(raw)
    p.close()
    return p


def _decode(raw: bytes) -> str:
    for enc in ("utf-8-sig", "cp1252", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")


def read_html(raw: str) -> Book:
    """An HTML page: chapters at its h1s (or h2s when there's one h1, the book title)."""
    doc = _html(raw)
    h1 = [t for lvl, t in doc.headings if lvl == 1]
    level = 1 if len(h1) >= 2 else 2
    marked = re.sub(r"(?is)<h([1-%d])[^>]*>(.*?)</h\1>" % level, lambda m: "\n\n# " + " ".join(html.unescape(re.sub(r"<[^>]+>", "", m.group(2))).split()) + "\n\n", raw)
    text = _html(marked).text()
    title = (h1[0] if len(h1) == 1 else "") or doc.title.strip()
    return Book(title=title, chapters=chapters_from_text(text))


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def read_epub(path: Path) -> Book:
    """An EPUB: one chapter per section in reading order (the spine), named from the table of
    contents, else the section's first heading. Covers, title pages and the like are dropped."""
    with zipfile.ZipFile(path) as z:
        try:
            container = ET.fromstring(z.read("META-INF/container.xml"))
        except KeyError as e:
            raise ValueError("That EPUB has no META-INF/container.xml") from e
        opf_path = next((el.get("full-path") for el in container.iter() if _local(el.tag) == "rootfile"), None)
        if not opf_path:
            raise ValueError("That EPUB doesn't say where its contents are")
        opf = ET.fromstring(z.read(opf_path))
        base = str(Path(opf_path).parent).replace("\\", "/")
        base = "" if base == "." else base + "/"
        meta = {"title": "", "creator": ""}
        manifest: dict[str, dict] = {}
        spine: list[str] = []
        toc_id = ""
        for el in opf.iter():
            name = _local(el.tag)
            if name in meta and not meta[name] and (el.text or "").strip():
                meta[name] = el.text.strip()
            elif name == "item":
                manifest[el.get("id", "")] = {"href": el.get("href", ""), "type": el.get("media-type", ""), "props": el.get("properties", "")}
            elif name == "spine":
                toc_id = el.get("toc", "")
            elif name == "itemref" and el.get("linear", "yes") != "no":
                spine.append(el.get("idref", ""))

        def full(href: str) -> str:
            from posixpath import normpath
            from urllib.parse import unquote

            return normpath(base + unquote(href.split("#")[0]))

        # Titles from the table of contents: EPUB 3 nav, else EPUB 2 NCX
        toc: dict[str, str] = {}
        nav = next((m for m in manifest.values() if "nav" in m["props"].split()), None)
        try:
            if nav:
                nav_dir = str(Path(full(nav["href"])).parent).replace("\\", "/")
                for m in re.finditer(r'(?is)<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', _decode(z.read(full(nav["href"])))):
                    from posixpath import normpath

                    target = normpath(f"{nav_dir}/{m.group(1).split('#')[0]}") if nav_dir not in ("", ".") else m.group(1).split("#")[0]
                    toc.setdefault(target, " ".join(html.unescape(re.sub(r"<[^>]+>", "", m.group(2))).split()))
            elif toc_id in manifest:
                ncx = ET.fromstring(z.read(full(manifest[toc_id]["href"])))
                ncx_dir = str(Path(full(manifest[toc_id]["href"])).parent).replace("\\", "/")
                for point in (el for el in ncx.iter() if _local(el.tag) == "navPoint"):
                    label = next((" ".join((t.text or "").split()) for t in point.iter() if _local(t.tag) == "text"), "")
                    src = next((c.get("src", "") for c in point if _local(c.tag) == "content"), "")
                    if src:
                        from posixpath import normpath

                        toc.setdefault(normpath(f"{ncx_dir}/{src.split('#')[0]}") if ncx_dir not in ("", ".") else src.split("#")[0], label)
        except (KeyError, ET.ParseError):
            toc = {}

        chapters: list[Chapter] = []
        for idref in spine:
            item = manifest.get(idref)
            if not item or "html" not in item["type"] or "nav" in item["props"].split():
                continue
            href = full(item["href"])
            try:
                doc = _html(_decode(z.read(href)))
            except KeyError:
                continue
            text = doc.text()
            if len(text) < MIN_CHAPTER:
                continue
            title = toc.get(href) or (doc.headings[0][1] if doc.headings else "") or doc.title.strip() or f"Section {len(chapters) + 1}"
            # Drop a heading line that repeats the title ("1. The Flood" / "The Flood"), so the
            # chapter name isn't read twice
            first, _, rest = text.partition("\n\n")
            first_n = " ".join(first.split()).lower()
            heading = doc.headings[0][1].lower() if doc.headings else ""
            if first_n and (first_n in (title.lower(), heading) or title.lower().endswith(first_n)):
                text = rest
            chapters.append(Chapter(title[:120], text))
    return Book(title=meta["title"], author=meta["creator"], chapters=chapters)


def read_docx(path: Path) -> Book:
    """A Word document: chapters at its Heading 1 paragraphs (Heading 2 if there's at most one)."""
    W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    with zipfile.ZipFile(path) as z:
        try:
            doc = ET.fromstring(z.read("word/document.xml"))
        except KeyError as e:
            raise ValueError("That isn't a Word document (.docx)") from e
        title = author = ""
        try:
            core = ET.fromstring(z.read("docProps/core.xml"))
            for el in core:
                if _local(el.tag) == "title":
                    title = (el.text or "").strip()
                elif _local(el.tag) == "creator":
                    author = (el.text or "").strip()
        except KeyError:
            pass
    paras: list[tuple[int, str]] = []  # (heading level or 0, text)
    for p in doc.iter(f"{W}p"):
        style = next((s.get(f"{W}val", "") for s in p.iter(f"{W}pStyle")), "")
        parts = []
        for el in p.iter():
            if el.tag == f"{W}t":
                parts.append(el.text or "")
            elif el.tag == f"{W}tab":
                parts.append(" ")
            elif el.tag in (f"{W}br", f"{W}cr"):
                parts.append("\n")
        text = "".join(parts).strip()
        if not text:
            continue
        m = re.match(r"(?i)heading\s?(\d)", style)
        level = int(m.group(1)) if m else (1 if style.lower() == "title" else 0)
        if style.lower() == "title" and not title:
            title = text
            continue
        paras.append((level, text))
    h1 = sum(1 for lv, _ in paras if lv == 1)
    level = 1 if h1 >= 2 else 2
    lines = [f"# {t}" if 0 < lv <= level else t for lv, t in paras]
    text = "\n\n".join(lines)
    return Book(title=title, author=author, chapters=split_by_headings(text) or split_into_parts(text))


def read_pdf(path: Path) -> Book:
    """A PDF: chapters from its bookmarks when it has them, else heading lines in the text.
    Scanned PDFs (pictures of pages) have no text to read."""
    try:
        from pypdf import PdfReader
    except ImportError as e:
        raise RuntimeError("Reading PDFs needs pypdf in the studio (rebuild it: docker compose build studio)") from e
    reader = PdfReader(str(path))
    pages = [(pg.extract_text() or "") for pg in reader.pages]
    if sum(len(p.strip()) for p in pages) < 200:
        raise ValueError("That PDF has no text to read (it may be scanned pages); run it through OCR first")
    info = reader.metadata or {}
    title = str(info.get("/Title") or "").strip()
    author = str(info.get("/Author") or "").strip()
    # Top-level bookmarks with the page each starts on
    marks: list[tuple[str, int]] = []
    try:
        for item in reader.outline:
            if isinstance(item, list):
                continue
            try:
                marks.append((str(item.title).strip(), reader.get_destination_page_number(item)))
            except Exception:  # noqa: BLE001 — a broken bookmark
                continue
    except Exception:  # noqa: BLE001 — no or unreadable outline
        marks = []
    marks = sorted({p: t for t, p in marks if t}.items())
    if len(marks) >= 2:
        chapters = []
        if marks[0][0] > 0:
            front = "\n".join(pages[: marks[0][0]])
            if len(front.strip()) >= MIN_CHAPTER * 5:
                chapters.append(Chapter("Opening", "\n\n".join(paragraphs(front))))
        for n, (start, name) in enumerate(marks):
            end = marks[n + 1][0] if n + 1 < len(marks) else len(pages)
            raw = "\n".join(pages[start:end]).lstrip()
            # The chapter's heading line, so the name isn't read twice. PDF text has no blank
            # lines, so drop it before the lines are joined into paragraphs.
            first, _, rest = raw.partition("\n")
            if " ".join(first.split()).lower().rstrip(".:") == " ".join(name.split()).lower().rstrip(".:"):
                raw = rest
            body = "\n\n".join(paragraphs(raw))
            if body.strip():
                chapters.append(Chapter(name[:120], body))
        if chapters:
            return Book(title=title, author=author, chapters=chapters)
    text = "\n".join(pages)
    return Book(title=title, author=author, chapters=[Chapter(c.title, "\n\n".join(paragraphs(c.text))) for c in chapters_from_text(text)])


def read_book(path: Path) -> Book:
    ext = path.suffix.lower()
    if ext == ".epub":
        book = read_epub(path)
    elif ext == ".pdf":
        book = read_pdf(path)
    elif ext == ".docx":
        book = read_docx(path)
    elif ext in (".html", ".htm", ".xhtml"):
        book = read_html(_decode(path.read_bytes()))
    elif ext in (".txt", ".md", ".markdown"):
        book = from_text(_decode(path.read_bytes()))
    else:
        raise ValueError(f"{path.name}: use a TXT, Markdown, HTML, EPUB, PDF or Word (.docx) file")
    if not book.title:
        book.title = re.sub(r"[-_]+", " ", path.stem).strip().title()
    if not book.chapters:
        raise ValueError(f"Found no text to read in {path.name}")
    return book


# --- speaking and encoding ----------------------------------------------------------------


def speak(voice_url: str, text: str, voice: str, speed: float) -> bytes:
    """WAV bytes for `text` from the voice service (no word timings: they aren't needed here and
    Whisper would double the time)."""
    body = json.dumps({"text": text, "voice": voice, "speed": speed, "words": False}).encode()
    req = urllib.request.Request(f"{voice_url.rstrip('/')}/speak", data=body, headers={"Content-Type": "application/json"}, method="POST")
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=600) as r:
                return base64.b64decode(json.loads(r.read())["audio"])
        except urllib.error.HTTPError as e:
            msg = e.read().decode("utf-8", "replace")[:200]
            if e.code == 503 and attempt < 2:  # models still loading
                import time

                time.sleep(15)
                continue
            raise RuntimeError(f"The voice service couldn't read a passage with voice '{voice}': {msg}") from e
        except (urllib.error.URLError, OSError) as e:
            if attempt < 2:
                import time

                time.sleep(5)
                continue
            raise RuntimeError("The voice service isn't answering (VOICE_URL)") from e
    raise RuntimeError("The voice service isn't answering (VOICE_URL)")


class WavWriter:
    """Appends WAV pieces (and silence) into one 16-bit mono file without holding it in memory."""

    def __init__(self, dest: Path):
        self.w = wave.open(str(dest), "wb")
        self.rate = 0
        self.frames = 0

    def add(self, wav_bytes: bytes) -> None:
        import io

        with wave.open(io.BytesIO(wav_bytes)) as r:
            if r.getsampwidth() != 2 or r.getnchannels() != 1:
                raise RuntimeError("The voice service sent audio in an unexpected format")
            if not self.rate:
                self.rate = r.getframerate()
                self.w.setnchannels(1)
                self.w.setsampwidth(2)
                self.w.setframerate(self.rate)
            elif r.getframerate() != self.rate:
                raise RuntimeError("The voice service changed sample rate mid-chapter")
            n = r.getnframes()
            self.w.writeframes(r.readframes(n))
            self.frames += n

    def pause(self, seconds: float) -> None:
        if self.rate:
            n = int(self.rate * seconds)
            self.w.writeframes(b"\0\0" * n)
            self.frames += n

    def close(self) -> float:
        if not self.rate:  # nothing was spoken: still a valid file
            self.w.setnchannels(1)
            self.w.setsampwidth(2)
            self.w.setframerate(SAMPLE_RATE)
        self.w.close()
        return self.frames / (self.rate or SAMPLE_RATE)


def encode_mp3(wav: Path, dest: Path, tags: dict[str, str], cover: Path | None = None, bitrate: str = "64k") -> None:
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(wav)]
    if cover:
        cmd += ["-i", str(cover), "-map", "0:a", "-map", "1:v", "-c:v", "mjpeg", "-disposition:v", "attached_pic", "-metadata:s:v", "title=Cover"]
    cmd += ["-c:a", "libmp3lame", "-b:a", bitrate, "-ac", "1", "-id3v2_version", "3"]
    for k, v in tags.items():
        if v:
            cmd += ["-metadata", f"{k}={v}"]
    cmd.append(str(dest))
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"ffmpeg couldn't make {dest.name}: {r.stderr.strip()[-300:]}")


def _num(v, default: float, lo: float, hi: float) -> float:
    try:
        return min(hi, max(lo, float(v)))
    except (TypeError, ValueError):
        return default


def load(p: dict, data: Path) -> Book:
    """The book a job (or preview) asks for: a file in the studio's media, or pasted text."""
    if p.get("book"):
        from .videojobs import media_path

        book = read_book(media_path(str(p["book"]), data))
    else:
        book = from_text(str(p.get("text") or ""), str(p.get("title") or ""))
        if not book.title:
            book.title = "Audiobook"
    if p.get("title"):
        book.title = str(p["title"]).strip()[:200]
    if p.get("author"):
        book.author = str(p["author"]).strip()[:200]
    return book


def check(p: dict, data: Path) -> str | None:
    if not p.get("book") and len(str(p.get("text") or "").strip()) < 20:
        return "Pick a book file (TXT, EPUB, PDF, Word…) or paste the text"
    if len(str(p.get("text") or "")) > MAX_TEXT:
        return f"The text is too long (at most {MAX_TEXT // 1_000_000} million characters)"
    sel = p.get("chapters")
    if sel is not None and (not isinstance(sel, list) or not all(isinstance(i, int) for i in sel)):
        return "chapters is a list of chapter numbers (0 is the first)"
    if p.get("book"):
        try:
            from .videojobs import media_path

            path = media_path(str(p["book"]), data)
        except ValueError as e:
            return str(e)
        if path.suffix.lower() not in BOOK_EXT:
            return f"{path.name}: use a TXT, Markdown, HTML, EPUB, PDF or Word (.docx) file"
    return None


def run(p: dict, data: Path, voice_url: str | None, out_dir, progress, cancelled) -> dict:
    """Reads the book aloud: one tagged MP3 per chapter, plus an M3U playlist. Returns {message, files}."""
    if not voice_url:
        raise RuntimeError("Audiobooks need the voice service (VOICE_URL); start it with docker compose up -d voice")
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg isn't installed in the studio")
    progress("reading the book")
    book = load(p, data)
    voice = str(p.get("voice") or "af_heart")
    speed = _num(p.get("speed"), 1.0, 0.6, 1.6)
    sel = p.get("chapters")
    picked = [(i, c) for i, c in enumerate(book.chapters) if sel is None or i in set(sel)]
    if not picked:
        raise ValueError("None of the chosen chapters are in the book")
    cover = None
    if p.get("cover"):
        from . import pictures

        cover = pictures.path_of(str(p["cover"]), data)
    out: Path = out_dir(book.title)
    total = len(picked)
    width = max(2, len(str(total)))
    album = book.title
    files: list[Path] = []
    seconds = 0.0
    with tempfile.TemporaryDirectory() as tmp:
        for n, (idx, ch) in enumerate(picked, 1):
            pieces = chunks(ch.text)
            label = f"chapter {n} of {total} (“{ch.title[:40]}”)"
            wav = Path(tmp) / f"{n}.wav"
            w = WavWriter(wav)
            try:
                if n == 1 and p.get("announce", True) is not False:
                    intro = album + (f". Written by {book.author}." if book.author else ".")
                    w.add(speak(voice_url, intro, voice, speed))
                    w.pause(1.5)
                w.add(speak(voice_url, ch.title.rstrip(".") + ".", voice, speed))
                w.pause(1.2)
                for k, piece in enumerate(pieces, 1):
                    if cancelled():
                        raise InterruptedError
                    progress(f"{label}: {int((k - 1) / max(1, len(pieces)) * 100)}%")
                    w.add(speak(voice_url, piece, voice, speed))
                    w.pause(0.6)
                w.pause(1.5)
            finally:
                seconds += w.close()
            progress(f"{label}: saving the MP3")
            # No spaces: the harness only serves studio files whose names are [A-Za-z0-9._-]
            name = f"{str(n).zfill(width)}-{slug(ch.title, 'chapter')[:60]}.mp3"
            dest = out / name
            encode_mp3(wav, dest, {"title": ch.title, "album": album, "artist": book.author, "album_artist": book.author, "track": f"{n}/{total}", "genre": "Audiobook"}, cover)
            files.append(dest)
            wav.unlink(missing_ok=True)
    playlist = out / f"{slug(album, 'audiobook')}.m3u"
    playlist.write_text("#EXTM3U\n" + "".join(f"#EXTINF:-1,{f.stem}\n{f.name}\n" for f in files), encoding="utf-8")
    hours, rem = divmod(int(seconds), 3600)
    length = f"{hours} h {rem // 60} min" if hours else f"{max(1, rem // 60)} min"
    return {
        "message": f"“{album}” read by {voice}: {total} chapter{'s' if total != 1 else ''}, {length}.",
        "files": [str(f.relative_to(data)) for f in [*files, playlist]],
    }
