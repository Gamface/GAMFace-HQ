"""Tests for marketing packs' recordings and clips (mcstudio/recordings.py).
python -m unittest tests.test_recordings -v   (from mission-control/studio)

Real ffmpeg; a fake voice service, and no YouTube (its answers are written here)."""

from __future__ import annotations

import base64
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from mcstudio import recordings as rec  # noqa: E402
from mcstudio.store import Jobs, Library  # noqa: E402
from mcstudio.videojobs import save_media  # noqa: E402
from mcstudio.worker import Worker, check_params  # noqa: E402
from test_studio import FakeVoice  # noqa: E402


def timed(text: str, start: float = 0.0, step: float = 0.4) -> list[tuple[float, float, str]]:
    return [(start + i * step, start + i * step + 0.3, w) for i, w in enumerate(text.split())]


class Words(unittest.TestCase):
    def test_automatic_captions_are_timed_per_word_without_the_rolling_repeats(self):
        body = {"events": [
            {"tStartMs": 0, "dDurationMs": 9000, "id": 1},
            {"tStartMs": 1000, "dDurationMs": 4000, "segs": [{"utf8": "the"}, {"utf8": " dawn", "tOffsetMs": 300}, {"utf8": " mission", "tOffsetMs": 700}]},
            {"tStartMs": 2990, "dDurationMs": 2000, "aAppend": 1, "segs": [{"utf8": "\n"}]},
            {"tStartMs": 3000, "dDurationMs": 4000, "segs": [{"utf8": "[Music]"}]},
            {"tStartMs": 5000, "dDurationMs": 2000, "segs": [{"utf8": ">> to"}, {"utf8": " Vesta", "tOffsetMs": 400}]},
        ]}
        words = rec.caption_words(body)
        self.assertEqual([w[2] for w in words], ["the", "dawn", "mission", "to", "Vesta"])
        self.assertEqual([w[0] for w in words], [1.0, 1.3, 1.7, 5.0, 5.4])
        self.assertTrue(all(a < z for a, z, _ in words))

    def test_the_uploaders_captions_are_spread_over_each_line(self):
        words = rec.caption_words({"events": [{"tStartMs": 2000, "dDurationMs": 2000, "segs": [{"utf8": "Four words in here."}]}]})
        self.assertEqual([w[0] for w in words], [2.0, 2.5, 3.0, 3.5])

    def test_whispers_split_words_are_joined(self):
        w = lambda *t: [x[2] for x in rec.whole_words([{"text": s, "start": i, "end": i + 0.5} for i, s in enumerate(t)], 10)]  # noqa: E731
        self.assertEqual(w("about", "50", ",000", "or", "60", "%", "...", "it", "'s", "done", "."), ["about", "50,000", "or", "60%...", "it's", "done."])
        self.assertEqual(rec.whole_words([{"text": "5", "start": 1, "end": 2}, {"text": "%", "start": 2, "end": 3}], 10), [(11.0, 13.0, "5%")])

    def test_captions_in_capitals_become_sentences(self):
        w = lambda s: " ".join(x[2] for x in rec.quiet_caps(timed(s)))  # noqa: E731
        self.assertEqual(w("THE MOON IS FAR. I'M GOING. ITS CRATER"), "The moon is far. I'm going. Its crater")
        self.assertEqual(w("NASA went to the Moon with JPL"), "NASA went to the Moon with JPL")
        both = w("THIS PART WAS TYPED BY SOMEONE IN CAPITALS. " * 6 + "Then another person at JPL took over from them. " * 6)
        self.assertTrue(both.startswith("This part was typed by someone in capitals. This part"), both[:60])
        self.assertTrue(both.endswith("Then another person at JPL took over from them."), both[-60:])

    def test_captions_are_the_original_language_never_a_translation(self):
        j = lambda u: [{"ext": "vtt", "url": "x"}, {"ext": "json3", "url": u}]  # noqa: E731
        auto = {"de": j("de"), "en": j("en"), "en-orig": j("orig")}
        self.assertEqual(rec.pick_track({"language": "en", "subtitles": {"live_chat": j("chat"), "en-GB": j("own")}, "automatic_captions": auto}), ("own", "en-GB"))
        self.assertEqual(rec.pick_track({"language": "en", "automatic_captions": auto}), ("orig", "en"))
        self.assertIsNone(rec.pick_track({"language": "fr", "automatic_captions": {"en": j("translated")}}))

    def test_passages_end_at_sentences_and_keep_their_times(self):
        words = timed(" ".join(["one two three four five six seven eight nine ten."] * 12))
        out = rec.passages(words)
        self.assertEqual([p["id"] for p in out], [f"s{i + 1}" for i in range(len(out))])
        self.assertTrue(all(p["text"].endswith("ten.") for p in out))
        self.assertEqual(" ".join(p["text"] for p in out).split(), [w[2] for w in words], "no word is lost")
        self.assertEqual(out[1]["start"], words[50][0])
        flat = rec.passages(timed("word " * 500))
        self.assertTrue(all(len(p["text"].split()) <= 110 for p in flat), "no punctuation: still cut up")

    def test_clip_edges_move_to_sentences_never_into_a_word(self):
        words = timed("End of one. This is the start of it and here it stops. Next one begins now.", 10)
        a, z = rec.snap(words, 12.2, 15.5)  # inside "is" and just before "stops."
        self.assertAlmostEqual(a, words[3][0] - 0.05, places=2)
        self.assertGreaterEqual(z, words[12][1])
        self.assertLess(z, words[13][0], "stops before the next sentence")
        plain = timed("no punctuation here at all just words going on and on for a while", 10)
        a, z = rec.snap(plain, 11.35, 14.35)
        self.assertTrue(any(abs(a + 0.05 - w[0]) < 0.01 for w in plain))
        self.assertFalse(any(w[0] < z < w[1] for w in plain))
        self.assertEqual(rec.snap([], 1, 9), (1, 9))


class RecordingJobs(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp())
        cls.lib, cls.jobs, cls.voice = Library(cls.tmp), Jobs(cls.tmp), FakeVoice()
        cls.worker = Worker(cls.lib, cls.jobs, None, cls.voice.url, cls.tmp)
        v, a = cls.tmp / "talk.mp4", cls.tmp / "talk.mp3"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=d=30:s=640x360:r=30", "-f", "lavfi", "-i", "sine=frequency=300:duration=30", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(v)], check=True)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(v), "-vn", str(a)], check=True)
        cls.video = save_media("talks", "My Talk.mp4", base64.b64encode(v.read_bytes()).decode(), cls.tmp)["path"]
        cls.audio = save_media("talks", "My Talk.mp3", base64.b64encode(a.read_bytes()).decode(), cls.tmp)["path"]

    def run_job(self, kind, **params):
        self.assertIsNone(check_params(kind, params, self.lib))
        j = self.jobs.add(kind, params, kind)
        self.worker.run(j)
        return self.jobs.get(j["id"])

    def probe(self, rel):
        out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", str(self.tmp / rel)], capture_output=True, text=True, check=True).stdout
        d = json.loads(out)
        v = next(s for s in d["streams"] if s["codec_type"] == "video")
        return v["width"], v["height"], float(d["format"]["duration"]), any(s["codec_type"] == "audio" for s in d["streams"])

    def test_clips_from_a_video_in_two_shapes(self):
        j = self.run_job("clips", media=self.video, title="My Talk", aspects=["9:16", "1:1"], clips=[{"n": 2, "start": 8, "end": 14, "title": "Why it's great: 100%", "hook": "Watch {this}, really"}])
        self.assertEqual(j["status"], "done", j.get("error"))
        vids = [f for f in j["result"]["files"] if f.endswith(".mp4")]
        self.assertEqual(len(vids), 2)
        self.assertRegex(vids[0], r"^outputs/clips/my-talk-[a-f0-9]{6}/02-why-it-s-great-100-9x16\.mp4$")
        self.assertEqual(self.probe(vids[0])[:2], (1080, 1920))
        self.assertEqual(self.probe(vids[1])[:2], (1080, 1080))
        _, _, dur, sound = self.probe(vids[0])
        self.assertTrue(3 <= dur <= 13 and sound)
        self.assertFalse(list((self.tmp / vids[0]).parent.glob("*.ass")), "no working files are left")

    def test_clips_from_sound_only_get_a_waveform(self):
        j = self.run_job("clips", media=self.audio, title="Audio", captions="none", hook=False, clips=[{"start": 5, "end": 11, "title": "x"}])
        self.assertEqual(j["status"], "done", j.get("error"))
        self.assertEqual(self.probe(j["result"]["files"][0])[:2], (1080, 1920))

    def test_youtube_is_asked_for_just_the_stretch_and_times_line_up(self):
        seen = []

        def fetched(vid, a, z, tmp):
            seen.append((vid, a, z))
            dest = tmp / "range.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(self.tmp / self.video), "-t", str(z - a), "-c", "copy", str(dest)], check=True)
            return dest, a

        with mock.patch.object(rec, "fetch_range", fetched):
            j = self.run_job("clips", youtube="abcdefghijk", title="T", clips=[{"start": 600, "end": 610, "title": "t"}])
        self.assertEqual(j["status"], "done", j.get("error"))
        self.assertEqual(seen, [("abcdefghijk", 596.0, 614.0)])
        made = j["result"]["clips"][0]
        self.assertTrue(596 <= made["start"] <= 604 and 605 <= made["end"] <= 614, made)

    def test_a_transcript_is_kept_out_of_the_job_list(self):
        said = [{"text": w[2], "start": w[0], "end": w[1]} for w in timed("This is what was said in the talk. " * 9)]
        with mock.patch.object(rec, "transcribe_words", lambda url, wav: said):
            j = self.run_job("recording", media=self.audio, title="New marketing pack")
        self.assertEqual(j["status"], "done", j.get("error"))
        got = json.loads(rec.transcript_file(self.tmp, j["result"]["transcript"]).read_text())
        self.assertEqual((got["title"], got["by"], got["passages"][0]["id"]), ("my talk", "whisper", "s1"))
        self.assertNotIn("what was said", (self.tmp / "jobs.json").read_text())
        silent = self.run_job("recording", media=self.audio)  # the fake voice service hears three words
        self.assertEqual(silent["status"], "failed")
        self.assertIn("Almost no speech", silent["error"])

    def test_youtube_is_listened_to_in_english_and_falls_back_to_its_captions(self):
        got = {"info": {"title": "T", "channel": "C", "duration": 60, "language": "en"}, "words": timed("These are the captions of it. " * 9), "language": "en"}
        said = [{"text": w[2], "start": w[0], "end": w[1]} for w in timed("This is what Whisper heard. " * 9)]
        downloads = []

        def download(vid, dest, **k):
            downloads.append(vid)
            return self.tmp / self.audio

        def text(**p):
            j = self.run_job("recording", youtube="abcdefghijk", **p)
            self.assertEqual(j["status"], "done", j.get("error"))
            t = json.loads(rec.transcript_file(self.tmp, j["id"]).read_text())
            return t["by"], t["passages"][0]["text"][:9]

        with mock.patch.object(rec, "youtube_info", lambda vid: got), mock.patch.object(rec, "_download", download), mock.patch.object(rec, "transcribe_words", lambda url, wav: said):
            self.assertEqual(text(), ("captions", "These are"))
            self.assertEqual(downloads, [], "captions need no download")
            self.assertEqual(text(listen=True), ("whisper", "This is w"))
            got["info"]["language"] = "pt-BR"
            self.assertEqual(text(listen=True), ("captions", "These are"))
            got["info"]["language"] = "en"
            with mock.patch.object(rec, "_download", side_effect=RuntimeError("403")):
                self.assertEqual(text(listen=True), ("captions", "These are"))
            got["words"] = []
            self.assertEqual(text(), ("whisper", "This is w"))
            got["info"]["language"] = "pt-BR"
            j = self.run_job("recording", youtube="abcdefghijk")
            self.assertIn("only works in English", j["error"])

    def test_a_refused_caption_request_still_leaves_the_video(self):
        info = {"title": "T", "language": "en", "automatic_captions": {"en-orig": [{"ext": "json3", "url": "u"}]}}
        y = mock.MagicMock()
        y.__enter__.return_value = y
        y.extract_info.return_value = info
        y.urlopen.side_effect = RuntimeError("HTTP Error 429")
        with mock.patch.object(rec, "_ydl", lambda **k: y):
            self.assertEqual(rec.youtube_info("abcdefghijk")["words"], [])

    def test_long_recordings_are_heard_in_pieces_cut_where_its_quiet(self):
        wav = self.tmp / "long.wav"
        # 40 s of tone with silence from 14 s to 15 s
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "aevalsrc='if(between(t,14,15),0,0.5*sin(2*PI*300*t))':d=40:s=16000", str(wav)], check=True)
        parts = rec.pieces(wav, 16)
        self.assertTrue(14 <= parts[0][1] <= 15, parts)
        self.assertEqual([a for a, _ in parts[1:]], [z for _, z in parts[:-1]])
        self.assertAlmostEqual(parts[-1][1], 40, places=1)
        with mock.patch.object(rec, "transcribe_words", lambda url, w: [{"text": "hi", "start": 1.0, "end": 1.2}]):
            words = rec.hear(wav, "http://voice", self.tmp, length=16)
        self.assertEqual([round(w[0] - a, 3) for w, (a, _) in zip(words, parts)], [1.0] * len(parts), "times count from the start of the recording")

    def test_checks(self):
        ck = lambda kind, **p: check_params(kind, p, self.lib)  # noqa: E731
        one = [{"start": 1, "end": 9}]
        self.assertIn("YouTube video id", ck("recording", youtube="http://10.0.0.1/x"))
        self.assertIn("isn't in the studio's media", ck("recording", media="../../etc/passwd"))
        self.assertIn("Give a YouTube video", ck("recording"))
        self.assertIn("Give a YouTube video", ck("clips", youtube="abcdefghijk", media=self.video, clips=one))
        self.assertIn("at least one clip", ck("clips", media=self.video))
        self.assertIn("ends", ck("clips", media=self.video, clips=[{"start": 9, "end": 1}]) .replace("has to end", "ends"))
        self.assertIn("can be 3 to 90 s", ck("clips", media=self.video, clips=[{"start": 0, "end": 200}]))
        self.assertIn("Shapes are", ck("clips", media=self.video, clips=one, aspects=["4:3"]))
        for bad in ("../jobs", "ABC", ""):
            with self.assertRaises(ValueError):
                rec.transcript_file(self.tmp, bad)


if __name__ == "__main__":
    unittest.main()
