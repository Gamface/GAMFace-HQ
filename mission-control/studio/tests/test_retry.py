"""Retrying a failed or cancelled job: only those, and only once per job."""

import tempfile
import unittest
from pathlib import Path

from mcstudio.store import Jobs


class RetryTests(unittest.TestCase):
    def test_retry_source(self):
        jobs = Jobs(Path(tempfile.mkdtemp()))
        j = jobs.add("vocals", {"song": "aaaaaaaaaaaa", "lyrics": "[Verse]\nhi"}, "Add vocals: x")
        self.assertEqual(jobs.retry_source("000000000000"), (None, "Job not found"))
        self.assertIn("Only a failed", jobs.retry_source(j["id"])[1])
        jobs.update(j, status="failed", error="ComfyUI isn't running")
        self.assertEqual(jobs.retry_source(j["id"]), (j, None))
        jobs.update(j, retriedAs="bbbbbbbbbbbb")
        self.assertIn("already been retried", jobs.retry_source(j["id"])[1])
        c = jobs.add("song", {"prompt": "x"}, "New song")
        jobs.cancel(c["id"])
        self.assertEqual(jobs.retry_source(c["id"])[1], None)


if __name__ == "__main__":
    unittest.main()
