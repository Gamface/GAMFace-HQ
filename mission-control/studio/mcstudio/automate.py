"""Automations in the studio:
- ComfyUI on demand: a job that needs ComfyUI while it's down asks the PC to start it (it
  writes data/comfy-wanted; scripts/setup-comfy-autostart.sh installs the WSL service that
  watches for it and runs the "Mission Control ComfyUI" scheduled task) and waits for it.
- Auto-retry: a job that failed only because ComfyUI wasn't running runs again by itself once
  ComfyUI is back (once per job, within a day).
- Watch folders: new videos saved to the shared Downloads folder (InstaDoodle, ToonBee or phone
  exports) are copied into the media folder "from-downloads", and new audio dropped in the
  Music folder's "HQ Inbox" subfolder is added to the library (not split). Only files saved
  after the watcher first ran count, and a file is taken once its size stops changing.
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

from . import imports, videojobs

COMFY_KINDS = {"song", "vocals", "upscale", "edit", "explainer"}
WANT_FILE = "comfy-wanted"


def needs_comfy(job: dict) -> bool:
    if job["type"] in COMFY_KINDS:
        return True
    return job["type"] == "themed_video" and "ai" in (job.get("params", {}).get("sources") or [])


def not_running(error: Exception | str) -> bool:
    return "ComfyUI isn't running" in str(error)


def ensure_comfy(comfy, data: Path, progress, wait: float | None = None, poll: float = 3.0) -> bool:
    """True when ComfyUI is up, after asking the PC to start it if it wasn't."""
    if comfy is None:
        return False
    if comfy.running():
        return True
    wait = float(os.environ.get("COMFY_START_WAIT", "150")) if wait is None else wait
    try:
        (data / WANT_FILE).write_text(str(int(time.time())))
    except OSError:
        pass
    progress("ComfyUI isn't running: asking the PC to start it")
    deadline = time.time() + wait
    while time.time() < deadline:
        time.sleep(poll)
        if comfy.running():
            progress("ComfyUI is up")
            return True
    return False


def auto_retry(jobs, comfy, now_ms: int | None = None) -> list[dict]:
    """Runs again the jobs that failed because ComfyUI wasn't running, now that it is."""
    waiting = [j for j in jobs.items if j.get("waitingFor") == "comfy" and j["status"] == "failed" and not j.get("retriedAs")]
    if not waiting or comfy is None or not comfy.running():
        return []
    now_ms = now_ms or int(time.time() * 1000)
    made = []
    for j in waiting:
        jobs.update(j, waitingFor=None)
        if now_ms - int(j.get("finishedAt") or now_ms) > 24 * 3600_000:
            continue
        new = jobs.add(j["type"], dict(j["params"]), j["title"])
        jobs.update(new, retryOf=j["id"], autoRetry=True)
        jobs.update(j, retriedAs=new["id"])
        made.append(new)
    return made


class Watcher:
    """New files in the shared folders, taken into the studio by themselves."""

    def __init__(self, data: Path, library, save_upload):
        self.data = data
        self.library = library
        self.save_upload = save_upload
        self.file = data / "watch.json"
        try:
            self.state = json.loads(self.file.read_text())
        except (OSError, json.JSONDecodeError):
            self.state = {}
        self.state.setdefault("since", int(time.time() * 1000))
        self.state.setdefault("seen", {})
        self.state.setdefault("pending", {})
        self.state.setdefault("recent", [])
        self.save()

    def save(self) -> None:
        try:
            tmp = self.file.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.state))
            tmp.replace(self.file)
        except OSError:
            pass

    @staticmethod
    def clips_on() -> bool:
        return os.environ.get("WATCH_CLIPS", "on").lower() not in ("off", "0", "false", "no")

    @staticmethod
    def music_folder() -> str:
        name = os.environ.get("WATCH_MUSIC_FOLDER", "HQ Inbox").strip()
        return "" if name.lower() in ("off", "0", "false", "no") else name

    def _ready(self, key: str, sig: str, modified: int) -> bool:
        """New, and the same size and time as on the last look (finished copying)."""
        if key in self.state["seen"]:
            return False
        if modified < self.state["since"]:
            self.state["seen"][key] = sig  # there before the watcher: not taken
            return False
        if self.state["pending"].get(key) == sig:
            del self.state["pending"][key]
            return True
        self.state["pending"][key] = sig
        return False

    def scan(self) -> list[dict]:
        got: list[dict] = []
        roots = {name: (mount, host) for name, mount, host in imports.roots()}
        if self.clips_on() and "downloads" in roots:
            mount, _ = roots["downloads"]
            for f in imports.find("", mount, imports.VIDEOS):
                key = f"downloads/{f['path']}"
                if not self._ready(key, f"{f['sizeMB']}:{f['modified']}", f["modified"]):
                    continue
                try:
                    out = videojobs.import_media(mount / f["path"], "from-downloads", self.data)
                    got.append({"kind": "clip", "name": f["name"], "to": f"media/{out['folder']}", "at": int(time.time() * 1000)})
                except (OSError, ValueError) as e:
                    got.append({"kind": "error", "name": f["name"], "error": str(e)[:200], "at": int(time.time() * 1000)})
                self.state["seen"][key] = "done"
        inbox = self.music_folder()
        if inbox and "music" in roots:
            root = roots["music"][0] / inbox
            if root.is_dir():
                for f in imports.find("", root, imports.AUDIO):
                    key = f"music-inbox/{f['path']}"
                    if not self._ready(key, f"{f['sizeMB']}:{f['modified']}", f["modified"]):
                        continue
                    src = root / f["path"]
                    try:
                        meta = self.save_upload(self.library, src.stem, src.read_bytes(), src.name)
                        got.append({"kind": "song", "name": f["name"], "to": meta["id"], "at": int(time.time() * 1000)})
                    except (OSError, ValueError, RuntimeError) as e:
                        got.append({"kind": "error", "name": f["name"], "error": str(e)[:200], "at": int(time.time() * 1000)})
                    self.state["seen"][key] = "done"
        if got:
            self.state["recent"] = (self.state["recent"] + got)[-30:]
        self.save()
        return got
