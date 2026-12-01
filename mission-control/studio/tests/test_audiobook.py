"""Tests for audiobooks: finding chapters in each book format, and reading a book into MP3s.
python -m unittest tests.test_audiobook -v   (from mission-control/studio)

The books are made here (EPUB and Word files are zips of XML; the PDF is written by hand). The
voice service is a fake that answers with a tone; ffmpeg is real (skipped without it)."""

from __future__ import annotations

import base64
import io
import json
import math
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
import wave
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from mcstudio import audiobook  # noqa: E402

HAVE_FFMPEG = shutil.which("ffmpeg") is not None
try:
    import pypdf  # noqa: F401

    HAVE_PYPDF = True
except ImportError:
    HAVE_PYPDF = False

PARA = "The rain had not stopped for three days, and the river was rising past the old stone marks. "


def tone_wav(seconds: float, rate: int = 24000) -> bytes:
    n = int(seconds * rate)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 220 * i / rate))) for i in range(n)))
    return buf.getvalue()


class FakeVoice:
    """/speak answers with a short tone and remembers what it was asked."""

    def __init__(self):
        self.requests: list[dict] = []
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                outer.requests.append(body)
                data = json.dumps({"audio": base64.b64encode(tone_wav(0.2)).decode(), "seconds": 0.2, "words": [], "voice": body.get("voice")}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"


def make_epub(path: Path) -> Path:
    def page(title: str, body: str) -> str:
        return f'<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>{title}</title></head><body><h1>{title}</h1><p>{body}</p><p>{body}</p></body></html>'

    with zipfile.ZipFile(path, "w") as z:
        z.writestr("mimetype", "application/epub+zip")
        z.writestr("META-INF/container.xml", '<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
        z.writestr(
            "OEBPS/content.opf",
            '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>The River Book</dc:title><dc:creator>A. Writer</dc:creator></metadata>'
            '<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>'
            '<item id="c1" href="text/c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/c2.xhtml" media-type="application/xhtml+xml"/></manifest>'
            '<spine><itemref idref="cover"/><itemref idref="c1"/><itemref idref="c2"/></spine></package>',
        )
        z.writestr("OEBPS/nav.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><nav><ol><li><a href="text/c1.xhtml">1. The Flood</a></li><li><a href="text/c2.xhtml#top">2. After</a></li></ol></nav></body></html>')
        z.writestr("OEBPS/cover.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="cover.jpg"/></body></html>')
        z.writestr("OEBPS/text/c1.xhtml", page("The Flood", PARA * 3))
        z.writestr("OEBPS/text/c2.xhtml", page("After", PARA * 3 + 'A note.<sup><a epub:type="noteref" href="#n1">1</a></sup>'))
    return path


def make_docx(path: Path) -> Path:
    W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'

    def p(text: str, style: str = "") -> str:
        ps = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
        return f"<w:p>{ps}<w:r><w:t>{text}</w:t></w:r></w:p>"

    body = p("Storm Notes", "Title") + p("Morning", "Heading1") + p(PARA * 2) + p(PARA) + p("Evening", "Heading1") + p(PARA * 2)
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        z.writestr("word/document.xml", f'<?xml version="1.0"?><w:document {W}><w:body>{body}</w:body></w:document>')
        z.writestr("docProps/core.xml", '<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>B. Author</dc:creator></cp:coreProperties>')
    return path


def make_pdf(path: Path, pages: list[list[str]]) -> Path:
    """A plain PDF with one text line per row (Helvetica), written by hand."""
    objs: list[bytes] = []
    kids = []
    font_id = 3
    for i, lines in enumerate(pages):
        content_id = 4 + i * 2 + 1
        page_id = 4 + i * 2
        kids.append(page_id)
        ops = "BT /F1 11 Tf 50 750 Td 14 TL " + " ".join(f"({ln}) Tj T*" for ln in lines) + " ET"
        objs.append((page_id, f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {content_id} 0 R >>".encode()))
        objs.append((content_id, f"<< /Length {len(ops)} >>\nstream\n{ops}\nendstream".encode()))
    objs = [(1, b"<< /Type /Catalog /Pages 2 0 R >>"), (2, f"<< /Type /Pages /Kids [{' '.join(f'{k} 0 R' for k in kids)}] /Count {len(kids)} >>".encode()), (3, b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"), *objs]
    objs.sort()
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = {}
    for num, body in objs:
        offsets[num] = out.tell()
        out.write(f"{num} 0 obj\n".encode() + body + b"\nendobj\n")
    xref = out.tell()
    out.write(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode())
    for num, _ in objs:
        out.write(f"{offsets[num]:010d} 00000 n \n".encode())
    out.write(f"trailer << /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    path.write_bytes(out.getvalue())
    return path


class ChapterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_text_chapters_with_names(self):
        text = "My Book\n\nChapter 1\nThe Start\n\n" + PARA * 4 + "\n\nChapter 2\n\n" + PARA * 4 + "\n\nEpilogue\n\n" + PARA
        book = audiobook.from_text(text)
        self.assertEqual([c.title for c in book.chapters], ["Chapter 1: The Start", "Chapter 2", "Epilogue"])
        self.assertTrue(book.chapters[0].text.startswith("The rain"))

    def test_markdown_headings_and_title(self):
        book = audiobook.from_text("# Sea Stories\n\n## The Boat\n\n" + PARA * 3 + "\n\n## The Gull\n\n" + PARA * 3)
        self.assertEqual(book.title, "Sea Stories")
        self.assertEqual([c.title for c in book.chapters], ["The Boat", "The Gull"])  # the title line isn't a chapter

    def test_long_text_without_headings_is_cut_into_parts(self):
        text = "\n\n".join([PARA * 5] * 300)  # about 15 000 words
        book = audiobook.from_text(text)
        self.assertGreaterEqual(len(book.chapters), 2)
        self.assertTrue(all(c.title.startswith("Part ") for c in book.chapters))
        self.assertEqual(sum(c.words for c in book.chapters), len(text.split()))

    def test_hard_wrapped_lines_are_joined_and_page_numbers_dropped(self):
        paras = audiobook.paragraphs("The river rose over the low\nfields and into the town.\n\n12\n\nNobody slept. It was a long, un-\nquiet night.")
        self.assertEqual(paras, ["The river rose over the low fields and into the town.", "Nobody slept. It was a long, unquiet night."])

    def test_chunks_fit_the_voice_service(self):
        text = "\n\n".join([PARA * 12] * 6) + "\n\n" + "word " * 900
        pieces = audiobook.chunks(text)
        self.assertTrue(all(len(p) <= audiobook.CHUNK for p in pieces))
        self.assertEqual(" ".join(" ".join(pieces).split()), " ".join(text.split()))

    def test_epub(self):
        book = audiobook.read_book(make_epub(self.tmp / "river.epub"))
        self.assertEqual((book.title, book.author), ("The River Book", "A. Writer"))
        self.assertEqual([c.title for c in book.chapters], ["1. The Flood", "2. After"])  # cover dropped, names from the nav
        self.assertNotIn("The Flood", book.chapters[0].text[:20])  # heading not read twice
        self.assertNotIn("A note.1", book.chapters[1].text)  # footnote marks skipped

    def test_docx(self):
        book = audiobook.read_book(make_docx(self.tmp / "storm-notes.docx"))
        self.assertEqual((book.title, book.author), ("Storm Notes", "B. Author"))
        self.assertEqual([c.title for c in book.chapters], ["Morning", "Evening"])

    def test_html(self):
        raw = "<html><head><title>T</title></head><body><h1>Tales</h1><h2>One</h2><p>" + PARA * 3 + "</p><h2>Two</h2><p>" + PARA * 3 + "</p><script>x()</script></body></html>"
        path = self.tmp / "tales.html"
        path.write_text(raw)
        book = audiobook.read_book(path)
        self.assertEqual(book.title, "Tales")
        self.assertEqual([c.title for c in book.chapters], ["One", "Two"])
        self.assertNotIn("x()", book.chapters[-1].text)

    @unittest.skipUnless(HAVE_PYPDF, "pypdf isn't installed")
    def test_pdf_heading_lines(self):
        words = PARA.strip()
        pages = [["Chapter 1", words, words, "1"], ["Chapter 2", words, words, "2"]]
        book = audiobook.read_book(make_pdf(self.tmp / "two-chapters.pdf", pages))
        self.assertEqual([c.title for c in book.chapters], ["Chapter 1", "Chapter 2"])
        self.assertEqual(book.title, "Two Chapters")

    @unittest.skipUnless(HAVE_PYPDF, "pypdf isn't installed")
    def test_pdf_bookmarks_name_chapters_without_reading_the_heading_twice(self):
        from pypdf import PdfWriter

        words = PARA.strip()
        src = make_pdf(self.tmp / "plain.pdf", [["The Storm", words, words], ["The Calm", words, words]])
        w = PdfWriter(clone_from=str(src))
        w.add_outline_item("The Storm", 0)
        w.add_outline_item("The Calm", 1)
        marked = self.tmp / "marked.pdf"
        with open(marked, "wb") as f:
            w.write(f)
        book = audiobook.read_book(marked)
        self.assertEqual([c.title for c in book.chapters], ["The Storm", "The Calm"])
        self.assertTrue(all(c.text.startswith("The rain") for c in book.chapters), [c.text[:30] for c in book.chapters])

    def test_unknown_file_type(self):
        p = self.tmp / "book.rtf"
        p.write_text("{\\rtf1}")
        with self.assertRaises(ValueError):
            audiobook.read_book(p)


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg isn't installed")
class RunTests(unittest.TestCase):
    def setUp(self):
        self.data = Path(tempfile.mkdtemp())
        self.voice = FakeVoice()

    def tearDown(self):
        self.voice.server.shutdown()
        shutil.rmtree(self.data, ignore_errors=True)

    def out_dir(self, title: str) -> Path:
        d = self.data / "outputs" / "audiobook" / audiobook.slug(title)
        d.mkdir(parents=True, exist_ok=True)
        return d

    def test_reads_chosen_chapters_into_tagged_mp3s(self):
        media = self.data / "media" / "books"
        media.mkdir(parents=True)
        make_epub(media / "river.epub")
        steps: list[str] = []
        p = {"book": "media/books/river.epub", "voice": "bm_george", "speed": 1.1}
        self.assertIsNone(audiobook.check(p, self.data))
        result = audiobook.run(p, self.data, self.voice.url, self.out_dir, steps.append, lambda: False)
        mp3s = [f for f in result["files"] if f.endswith(".mp3")]
        self.assertEqual(len(mp3s), 2)
        # The harness serves only [A-Za-z0-9._/-] paths, so no spaces in the names
        self.assertTrue(all(re.fullmatch(r"[A-Za-z0-9._/-]+", f) for f in result["files"]), result["files"])
        self.assertTrue(result["files"][-1].endswith(".m3u"))
        self.assertIn("The River Book", result["message"])
        # No word timings asked for, the chosen voice and speed, the book announced once
        self.assertTrue(all(r["words"] is False and r["voice"] == "bm_george" and r["speed"] == 1.1 for r in self.voice.requests))
        self.assertEqual(self.voice.requests[0]["text"], "The River Book. Written by A. Writer.")
        self.assertEqual(sum(1 for r in self.voice.requests if "Written by" in r["text"]), 1)
        tags = json.loads(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format_tags:format=duration", "-of", "json", str(self.data / mp3s[1])], capture_output=True, text=True).stdout)["format"]
        self.assertEqual(tags["tags"]["album"], "The River Book")
        self.assertEqual(tags["tags"]["track"], "2/2")
        self.assertEqual(tags["tags"]["genre"], "Audiobook")
        self.assertGreater(float(tags["duration"]), 2)
        self.assertTrue(any("chapter 2 of 2" in s for s in steps))

        # Only the second chapter, pasted as text this time
        self.voice.requests.clear()
        text = "Chapter 1\n\n" + PARA * 3 + "\n\nChapter 2\n\n" + PARA * 3
        result = audiobook.run({"text": text, "title": "Pasted", "chapters": [1], "announce": False}, self.data, self.voice.url, self.out_dir, steps.append, lambda: False)
        self.assertEqual(len([f for f in result["files"] if f.endswith(".mp3")]), 1)
        self.assertEqual(self.voice.requests[0]["text"], "Chapter 2.")

    def test_cancel(self):
        with self.assertRaises(InterruptedError):
            audiobook.run({"text": "Chapter 1\n\n" + PARA * 30}, self.data, self.voice.url, self.out_dir, lambda t: None, lambda: True)

    def test_needs_the_voice_service(self):
        with self.assertRaises(RuntimeError):
            audiobook.run({"text": PARA}, self.data, None, self.out_dir, lambda t: None, lambda: False)

    def test_check(self):
        self.assertIsNotNone(audiobook.check({}, self.data))
        self.assertIsNotNone(audiobook.check({"book": "../etc/passwd"}, self.data))
        self.assertIsNotNone(audiobook.check({"text": PARA, "chapters": "all"}, self.data))
        self.assertIsNone(audiobook.check({"text": PARA}, self.data))


if __name__ == "__main__":
    unittest.main()
