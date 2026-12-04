"""Clips from the shared PC folders (InstaDoodle or ToonBee exports in Downloads): found newest
first, and copied into a media folder once."""

import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from mcstudio import imports, videojobs


class ClipTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.downloads = self.tmp / "downloads"
        self.downloads.mkdir()
        old = self.downloads / "old-doodle.mp4"
        old.write_bytes(b"old" * 10)
        week = time.time() - 7 * 86400
        os.utime(old, (week, week))
        (self.downloads / "toonbee-cartoon.mp4").write_bytes(b"new" * 10)
        (self.downloads / "song.mp3").write_bytes(b"x")
        self.env = mock.patch.dict(os.environ, {"IMPORT_DIR": str(self.tmp / "none"), "PICTURES_IMPORT_DIR": str(self.tmp / "none"), "DOWNLOADS_IMPORT_DIR": str(self.downloads), "DOWNLOADS_HOST_DIR": "C:\\Users\\me\\Downloads"})
        self.env.start()
        self.dir = mock.patch.object(imports, "IMPORT_DIR", self.tmp / "none")
        self.dir.start()

    def tearDown(self):
        self.env.stop()
        self.dir.stop()

    def test_recent_videos_newest_first(self):
        every = [f["path"] for f in imports.find_any("", imports.VIDEOS)]
        self.assertEqual(sorted(every), ["old-doodle.mp4", "toonbee-cartoon.mp4"])
        recent = imports.find_any("", imports.VIDEOS, recent_hours=48)
        self.assertEqual([f["path"] for f in recent], ["toonbee-cartoon.mp4"])
        self.assertEqual(recent[0]["folder"], "downloads")

    def test_import_into_media_once(self):
        data = self.tmp / "data"
        src = imports.resolve_any("C:\\Users\\me\\Downloads\\toonbee-cartoon.mp4", imports.VIDEOS)
        first = videojobs.import_media(src, "Cartoons", data)
        self.assertEqual((first["folder"], first["name"]), ("cartoons", "toonbee-cartoon.mp4"))
        self.assertTrue((data / first["path"]).is_file())
        self.assertTrue(videojobs.import_media(src, "cartoons", data).get("already"))
        self.assertEqual(len(list((data / "media" / "cartoons").iterdir())), 1)
        with self.assertRaises(ValueError):
            imports.resolve_any("song.mp3", imports.VIDEOS)


if __name__ == "__main__":
    unittest.main()
