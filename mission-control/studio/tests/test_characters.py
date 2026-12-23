"""Tests for recurring characters in explainers (who is in a scene, cut-outs, the whole job).
python -m unittest tests.test_characters -v   (from mission-control/studio)

Real ffmpeg; the whole job also needs Inkscape and uses a fake ComfyUI and voice service."""

from __future__ import annotations

import base64
import io
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from mcstudio import videojobs  # noqa: E402
from mcstudio.comfy import Comfy  # noqa: E402
from mcstudio.js.video import characters as chars, explainer  # noqa: E402
from mcstudio.store import Jobs, Library  # noqa: E402
from mcstudio.worker import Worker, check_params  # noqa: E402
from test_studio import FakeComfy, FakeVoice  # noqa: E402

NAMES = ["Marcus Vance", "Damien"]
SCRIPT = """# The bar
[Marcus | a dim neighbourhood bar at night]
Marcus sat alone. He refused every call from the people who cared about him, and he spent the last of the money that he could not really spare tonight.

[Damien, Marcus]
Then a stranger placed twenty dollars beside his empty glass.

Damien smiled.

[none | an empty street at dawn]
The city was quiet."""


def figure() -> bytes:
    """A red figure with a white eye and a gap between its legs, on a white background."""
    im = Image.new("RGB", (416, 608), "white")
    d = ImageDraw.Draw(im)
    d.ellipse((150, 60, 266, 176), fill=(200, 30, 30))
    d.rectangle((160, 170, 256, 540), fill=(200, 30, 30))
    d.ellipse((180, 100, 204, 124), fill="white")
    d.rectangle((190, 380, 226, 500), fill="white")  # the backdrop seen between the legs
    d.polygon([(20, 540), (160, 528), (160, 540)], fill=(196, 206, 232))  # a bluish floor shadow
    out = io.BytesIO()
    im.save(out, "PNG")
    return out.getvalue()


def busy() -> bytes:
    out = io.BytesIO()
    Image.effect_noise((416, 608), 120).convert("RGB").save(out, "PNG")
    return out.getvalue()


class WhoIsInAScene(unittest.TestCase):
    def test_tags_give_the_cast_and_place_and_are_not_spoken(self):
        s = explainer.split_script(SCRIPT, NAMES)
        self.assertFalse(any("[" in x["say"] or "|" in x["say"] for x in s), s)
        self.assertEqual(s[0]["chapter"], "The bar")
        long = [x for x in s if x["say"].startswith(("Marcus sat", "He refused"))]
        self.assertEqual(len(long), 2, "the first paragraph is long enough for two scenes")
        for x in long:
            self.assertEqual((x["cast"], x["picture"]), (["Marcus Vance"], "a dim neighbourhood bar at night"))
        stranger = next(x for x in s if x["say"].startswith("Then"))
        self.assertEqual(stranger["cast"], ["Damien", "Marcus Vance"], "in the order given, left to right")
        self.assertEqual(stranger["picture"], "a dim neighbourhood bar at night", "the place stays")
        self.assertEqual(next(x for x in s if x["say"] == "Damien smiled.")["cast"], ["Damien"], "named in the words")
        self.assertNotIn("cast", s[-1])
        self.assertEqual(s[-1]["picture"], "an empty street at dawn")

    def test_names_in_the_words(self):
        self.assertEqual(chars.named_in("Damien watched Marcus leave.", NAMES), ["Damien", "Marcus Vance"])
        self.assertEqual(chars.named_in("The mark on Damienne's door", NAMES), [])
        self.assertEqual(chars.named_in("Will you go? I will.", ["Will"]), ["Will"])
        self.assertEqual(chars.named_in("I will go.", ["Will"]), [])
        self.assertEqual(chars.named_in("Sam ran.", ["Sam Hill", "Sam Stone"]), [], "a shared first name is nobody's")
        self.assertEqual(chars.without_names("Marcus Vance’s boots, and Damien, waited.", NAMES), "boots, and, waited.")

    def test_no_place_leaves_the_names_out_of_the_picture(self):
        s = explainer.split_script("Marcus walked through the rain to the station.", NAMES)
        self.assertEqual(s[0]["picture"], "walked through the rain to the station.")

    def test_scripts_without_characters_are_read_as_before(self):
        s = explainer.split_script("[Bea | a garden]\nHello there.")
        self.assertEqual(s, [{"say": "[Bea | a garden] Hello there."}])

    def test_unknown_names_and_crowds(self):
        with self.assertRaisesRegex(ValueError, "no character called Bob. Characters: Marcus Vance, Damien"):
            explainer.split_script("[Bob | a bar]\nHello there.", NAMES)
        with self.assertRaisesRegex(ValueError, "up to 3"):
            chars.read_tag("A, B, C, D", ["A", "B", "C", "D"])


class CutOuts(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def test_the_background_goes_and_the_eyes_stay(self):
        (self.tmp / "a.png").write_bytes(figure())
        im = Image.open(chars.cut_out(self.tmp / "a.png", self.tmp / "cut.png"))
        self.assertEqual(im.mode, "RGBA")
        self.assertLess(im.width, 160)
        self.assertEqual(im.getpixel((1, 1))[3], 0)
        self.assertGreater(min(im.getpixel((192 - 150 + 6, 112 - 60 + 6))), 200, "the eye is white and solid")
        self.assertEqual(im.getpixel((208 - 150 + 6, 440 - 60 + 6))[3], 0, "the gap is see-through")

    def test_the_whole_figure_is_in_the_videos_shape(self):
        (self.tmp / "a.png").write_bytes(figure())
        cut = chars.cut_out(self.tmp / "a.png", self.tmp / "cut.png")
        Image.new("RGB", (1216, 832), (0, 0, 255)).save(self.tmp / "bg.png")
        for aspect, size in (("16:9", (1216, 684)), ("9:16", (468, 832)), ("1:1", (832, 832))):
            im = Image.open(chars.place_cast(self.tmp / "bg.png", [(cut, {})], self.tmp / "scene.png", aspect)).convert("RGB")
            self.assertEqual(im.size, size)
            red = [y for y in range(im.height) if im.getpixel((im.width // 2 - 20 * im.height // 832, y))[0] > 150]
            self.assertLess(max(red), im.height * 0.94, "the feet stay in frame when the camera zooms")

    def test_a_drawing_that_cannot_be_cut_out_is_drawn_again(self):
        src = self.tmp / "char.png"
        src.write_bytes(busy())
        seeds = []

        def draw(prompt, size, model, seed, keep_loaded=False):
            seeds.append(seed)
            return figure()

        with mock.patch.object(explainer.images, "generate_png", draw):
            explainer._cut_out("Bea", src, self.tmp / "cut.png", ("a bee", 5), lambda *_: None)
        self.assertEqual(seeds, [106])
        self.assertTrue((self.tmp / "cut.png").exists())
        src.write_bytes(busy())
        with self.assertRaisesRegex(ValueError, "background isn't plain enough"):
            explainer._cut_out("Bea", src, self.tmp / "cut2.png", None, lambda *_: None)


@unittest.skipUnless(shutil.which("inkscape"), "Inkscape not installed (title cards)")
class CharacterVideo(unittest.TestCase):
    def test_the_job(self):
        tmp = Path(tempfile.mkdtemp())
        lib, jobs, comfy = Library(tmp), Jobs(tmp), FakeComfy()
        comfy.png = figure()
        worker = Worker(lib, jobs, Comfy(comfy.url), FakeVoice().url, tmp)
        media = videojobs.save_media("people", "damien.png", base64.b64encode(figure()).decode(), tmp)
        good = {"title": "A Friend", "script": SCRIPT, "style": "3d cartoon", "characters": [{"name": "Marcus Vance", "look": "a man in an olive jacket"}, {"name": "Damien", "image": media["path"]}]}

        def bad(characters, script=SCRIPT):
            return check_params("explainer", {**good, "characters": characters, "script": script}, lib)

        self.assertEqual(bad([{"name": "Damien", "image": "../../etc/passwd"}]), "That isn't in the studio's media")
        self.assertIn("describe the look", bad([{"name": "Marcus Vance"}]))
        self.assertIn("no character called Damien", bad([{"name": "Marcus Vance", "look": "a man"}]))
        self.assertIn("No scene has a character", bad([{"name": "Bea", "look": "a bee"}], "Nobody is named in this script."))
        self.assertIn("characters must be", bad("Bea"))
        self.assertIsNone(check_params("explainer", good, lib))

        def make(params):
            j = jobs.add("explainer", params, "explainer")
            worker.run(j)
            j = jobs.get(j["id"])
            self.assertEqual(j["status"], "done", j.get("error"))
            return j["result"]

        r = make(good)
        self.assertTrue(any(f.endswith(".mp4") for f in r["files"]))
        self.assertEqual(sorted(Path(f).name for f in r["files"] if "/characters/" in f), sorted(chars.sheet_name(n) for n in NAMES))
        texts = [n["inputs"]["text"] for p in comfy.prompts for n in p.values() if n["class_type"] == "CLIPTextEncode"]
        self.assertEqual(len([t for t in texts if "olive jacket" in t]), 1, "drawn once")
        self.assertEqual(len([t for t in texts if "dim neighbourhood bar" in t]), 1, "one bar for all its scenes")
        self.assertEqual(len(texts), 3, texts)
        self.assertFalse(any("Marcus" in t or "Damien" in t for t in texts))
        self.assertFalse(any("stylized characters" in t for t in texts), "the style doesn't add people, even to the empty street")
        self.assertIn("no people", next(t for t in texts if "empty street" in t))
        self.assertNotIn("clay figure", chars.background_prompt("a kitchen", explainer.stl.STYLES["clay"]["prompt"]))
        self.assertIn("clay figure", explainer.stl.STYLES["clay"]["prompt"])
        project = next((tmp / "outputs").rglob("project.json"))
        srt = next(project.parent.glob("*.srt")).read_text()
        self.assertNotIn("[", srt)
        self.assertNotIn("neighbourhood", srt)
        # Made again without characters: they're gone, not kept from last time
        make({**good, "characters": [], "script": "The city was quiet that morning.\n\nNobody was there."})
        self.assertEqual(json.loads(project.read_text())["characters"], [])


if __name__ == "__main__":
    unittest.main()
