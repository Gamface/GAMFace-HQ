"""Studio automations: ComfyUI on demand, auto-retry, watch folders, song to video."""

import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from mcstudio import automate, imports
from mcstudio.comfy import ComfyError
from mcstudio.store import Jobs, Library
from mcstudio.worker import Worker


class FakeComfy:
    def __init__(self, up_after=0):
        self.calls = 0
        self.up_after = up_after

    def running(self):
        self.calls += 1
        return self.calls > self.up_after


class ComfyTests(unittest.TestCase):
    def test_needs_comfy(self):
        self.assertTrue(automate.needs_comfy({"type": "vocals", "params": {}}))
        self.assertTrue(automate.needs_comfy({"type": "themed_video", "params": {"sources": ["stock", "ai"]}}))
        self.assertFalse(automate.needs_comfy({"type": "themed_video", "params": {"sources": ["stock"]}}))
        self.assertFalse(automate.needs_comfy({"type": "practice", "params": {}}))

    def test_asks_the_pc_and_waits(self):
        data = Path(tempfile.mkdtemp())
        notes = []
        self.assertTrue(automate.ensure_comfy(FakeComfy(up_after=2), data, notes.append, wait=2, poll=0.01))
        self.assertTrue((data / "comfy-wanted").exists(), "the WSL service watches this file")
        self.assertEqual(notes, ["ComfyUI isn't running: asking the PC to start it", "ComfyUI is up"])
        self.assertFalse(automate.ensure_comfy(FakeComfy(up_after=10**6), data, notes.append, wait=0.05, poll=0.01))
        self.assertFalse(automate.ensure_comfy(None, data, notes.append))

    def test_failed_for_want_of_comfy_runs_again_once(self):
        data = Path(tempfile.mkdtemp())
        lib, jobs = Library(data / "library"), Jobs(data)
        down = FakeComfy(up_after=10**6)
        w = Worker(lib, jobs, down, None, data)
        with mock.patch.dict(os.environ, {"COMFY_START_WAIT": "0"}), mock.patch.object(Worker, "do_upscale", side_effect=ComfyError("ComfyUI isn't running on the PC"), create=True):
            job = jobs.add("upscale", {"picture": "pictures/a.png"}, "Upscale 4x: a.png")
            w.run(job)
        j = jobs.get(job["id"])
        self.assertEqual((j["status"], j["waitingFor"]), ("failed", "comfy"))
        self.assertIn("runs again by itself", j["error"])
        self.assertEqual(automate.auto_retry(jobs, down), [], "still down: nothing yet")
        made = automate.auto_retry(jobs, FakeComfy())
        self.assertEqual(len(made), 1)
        self.assertEqual((made[0]["type"], made[0]["params"], made[0]["retryOf"], made[0]["autoRetry"]), ("upscale", {"picture": "pictures/a.png"}, job["id"], True))
        self.assertEqual(jobs.get(job["id"])["retriedAs"], made[0]["id"])
        self.assertEqual(automate.auto_retry(jobs, FakeComfy()), [], "once only")
        # The auto-retry failing the same way doesn't wait again
        with mock.patch.dict(os.environ, {"COMFY_START_WAIT": "0"}), mock.patch.object(Worker, "do_upscale", side_effect=ComfyError("ComfyUI isn't running on the PC"), create=True):
            w.run(made[0])
        self.assertIsNone(jobs.get(made[0]["id"]).get("waitingFor"))

    def test_song_to_video_queues_split_video_and_shorts(self):
        data = Path(tempfile.mkdtemp())
        lib, jobs = Library(data / "library"), Jobs(data)
        song = lib.create("All Blacks (vocals)", "vocals")
        w = Worker(lib, jobs, FakeComfy(), None, data)
        with mock.patch.object(Worker, "do_vocals", return_value={"message": "ok", "song": song["id"], "files": []}):
            job = jobs.add("vocals", {"song": "x", "lyrics": "la", "then_videos": True}, "Add vocals")
            w.run(job)
        queued = [j["type"] for j in jobs.items if j["status"] == "queued"]
        self.assertEqual(queued, ["split", "music_video", "shorts"])


class WatchTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.downloads = self.tmp / "downloads"
        self.music = self.tmp / "music"
        (self.music / "HQ Inbox").mkdir(parents=True)
        self.downloads.mkdir()
        (self.downloads / "old.mp4").write_bytes(b"old")
        old = time.time() - 3600
        os.utime(self.downloads / "old.mp4", (old, old))
        (self.music / "Song I had.mp3").write_bytes(b"x")
        self.env = mock.patch.dict(os.environ, {"DOWNLOADS_IMPORT_DIR": str(self.downloads), "PICTURES_IMPORT_DIR": str(self.tmp / "none"), "WATCH_CLIPS": "on", "WATCH_MUSIC_FOLDER": "HQ Inbox"})
        self.env.start()
        self.dir = mock.patch.object(imports, "IMPORT_DIR", self.music)
        self.dir.start()
        self.added = []

    def tearDown(self):
        self.env.stop()
        self.dir.stop()

    def fake_upload(self, library, title, data, filename):
        self.added.append((title, filename))
        return {"id": "a" * 12, "title": title}

    def test_new_files_are_taken_once_they_stop_growing(self):
        data = self.tmp / "data"
        data.mkdir()
        w = automate.Watcher(data, None, self.fake_upload)
        self.assertEqual(w.scan(), [], "nothing new")
        (self.downloads / "toonbee cartoon.mp4").write_bytes(b"new" * 100)
        (self.music / "HQ Inbox" / "New Beat.mp3").write_bytes(b"beat")
        (self.music / "Elsewhere.mp3").write_bytes(b"not in the inbox")
        self.assertEqual(w.scan(), [], "first sight: wait until it stops changing")
        got = w.scan()
        self.assertEqual(sorted((g["kind"], g["name"]) for g in got), [("clip", "toonbee cartoon.mp4"), ("song", "New Beat.mp3")])
        self.assertTrue((data / "media" / "from-downloads" / "toonbee-cartoon.mp4").is_file())
        self.assertEqual(self.added, [("New Beat", "New Beat.mp3")])
        self.assertEqual(w.scan(), [], "taken once")
        # Remembered across restarts; the old file was never taken
        again = automate.Watcher(data, None, self.fake_upload)
        self.assertEqual(again.scan(), [])
        self.assertFalse((data / "media" / "from-downloads" / "old.mp4").exists())

    def test_off_switches(self):
        data = self.tmp / "data2"
        data.mkdir()
        with mock.patch.dict(os.environ, {"WATCH_CLIPS": "off", "WATCH_MUSIC_FOLDER": "off"}):
            w = automate.Watcher(data, None, self.fake_upload)
            (self.downloads / "later.mp4").write_bytes(b"x" * 10)
            w.scan()
            self.assertEqual(w.scan(), [])


if __name__ == "__main__":
    unittest.main()
