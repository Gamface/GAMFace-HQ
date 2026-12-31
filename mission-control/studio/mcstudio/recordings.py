"""Recordings for marketing packs: a YouTube video or an uploaded recording becomes timed
passages the writer can quote from (job "recording"), and the moments picked from it become
captioned short videos (job "clips").

The clip cutting is from ods-Jarvis's clipcut.py (commit 22006b6): only that stretch of a
YouTube video is downloaded, Whisper hears it again so a clip starts and stops at sentence
edges, the video is fitted over a blurred fill (sound only gets a waveform), with animated
captions, the hook as a headline and -14 LUFS audio. Nothing is ever posted.
"""

from __future__ import annotations

import json
import re
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Callable

import numpy as np

from .karaoke import transcribe_words
from .store import slug, write_json
from .videojobs import media_path

KINDS = ("recording", "clips")
LABELS = {"recording": "Transcript", "clips": "Clips"}
ALLOWED = {"recording": {"youtube", "media", "title", "listen"}, "clips": {"youtube", "media", "title", "clips", "aspects", "captions", "hook"}}

YOUTUBE_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
JOB_ID = re.compile(r"^[a-f0-9]{12}$")
AUDIO = {".wav", ".mp3", ".m4a", ".flac", ".ogg"}
VIDEO = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"}
ASPECTS = ("9:16", "1:1", "16:9")
CAPTIONS = ("highlight", "pop", "box", "subtle", "none")

MAX_SECONDS = 3 * 3600
PIECE = 600.0  # Whisper hears long recordings in pieces of about this long
PAD = 4.0  # seconds fetched and heard either side of a clip
SNAP = 3.0  # how far a boundary may move to land on a sentence edge
MIN_CLIP, MAX_CLIP, MAX_CLIPS = 3.0, 90.0, 12

Word = tuple[float, float, str]
Progress = Callable[[str], None]


# --- Checking a request --------------------------------------------------------------------

def check(kind: str, p: dict, data: Path) -> str | None:
    """What's wrong with a job request, or None."""
    if bool(p.get("youtube")) == bool(p.get("media")):
        return "Give a YouTube video or an uploaded recording"
    if p.get("youtube") and not YOUTUBE_ID.match(str(p["youtube"])):
        return "That isn't a YouTube video id"
    if p.get("media"):
        try:
            src = media_path(str(p["media"]), data)
        except ValueError as e:
            return str(e)
        if src.suffix.lower() not in AUDIO | VIDEO:
            return "Pick an audio or video file"
    if kind == "recording":
        return None
    clips = p.get("clips")
    if not isinstance(clips, list) or not clips:
        return "Pick at least one clip to cut"
    if len(clips) > MAX_CLIPS:
        return f"Cut at most {MAX_CLIPS} clips at a time"
    for i, c in enumerate(clips, 1):
        try:
            a, z = float(c["start"]), float(c["end"])
        except (KeyError, TypeError, ValueError):
            return f"Clip {i} needs a start and an end in seconds"
        if not (0 <= a < z <= MAX_SECONDS):
            return f"Clip {i} has to end after it starts"
        if not MIN_CLIP <= z - a <= MAX_CLIP:
            return f"Clip {i} is {z - a:.0f} s long; clips can be {MIN_CLIP:.0f} to {MAX_CLIP:.0f} s"
    aspects = p.get("aspects") or ["9:16"]
    if not isinstance(aspects, list) or not all(a in ASPECTS for a in aspects):
        return f"Shapes are {', '.join(ASPECTS)}"
    if (p.get("captions") or "highlight") not in CAPTIONS:
        return f"Captions are {', '.join(CAPTIONS)}"
    return None


# --- YouTube -----------------------------------------------------------------------------------

def _ydl(**opts):
    import yt_dlp

    # The log goes to the container's own; the studio user has no home folder for a cache
    return yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True, "noprogress": True, "noplaylist": True, "cachedir": False, "socket_timeout": 30, **opts})


def _youtube_url(vid: str) -> str:
    # Only ever a video page built from a checked id: yt-dlp would fetch any address it's given
    if not YOUTUBE_ID.match(vid):
        raise ValueError("That isn't a YouTube video id")
    return f"https://www.youtube.com/watch?v={vid}"


def _youtube_error(e: Exception) -> str:
    msg = re.sub(r"\x1b\[[0-9;]*m", "", str(e)).replace("ERROR: ", "")
    return re.sub(r"^\[youtube\] \S+: ", "", msg).split(". Use --")[0][:240]


def pick_track(info: dict) -> tuple[str, str] | None:
    """(caption address, language): the uploader's own captions, else the original automatic
    ones. Never a machine translation of them."""
    subs, auto = info.get("subtitles") or {}, info.get("automatic_captions") or {}
    lang = str(info.get("language") or "en")
    base = lang.split("-")[0]
    own = [k for k in subs if k != "live_chat"]
    order = [k for k in own if k == lang] + [k for k in own if k.split("-")[0] == base] + [k for k in own if k.split("-")[0] == "en"] + own
    for tracks, keys in ((subs, order), (auto, [k for k in auto if k.endswith("-orig")] + [k for k in (lang, base) if k in auto])):
        for k in keys:
            url = next((f["url"] for f in tracks[k] if f.get("ext") == "json3" and f.get("url")), None)
            if url:
                return url, k.replace("-orig", "")
    return None


def caption_words(body: dict) -> list[Word]:
    """Timed words from YouTube's json3 captions. Automatic ones are timed per word; the
    uploader's own are timed per line, so its words are spread over the line."""
    out: list[Word] = []
    events = [e for e in body.get("events") or [] if e.get("segs") and not e.get("aAppend")]
    for n, e in enumerate(events):
        start = e.get("tStartMs", 0) / 1000
        end = start + e.get("dDurationMs", 0) / 1000
        if n + 1 < len(events):  # automatic captions stay up while the next line is spoken
            end = min(end, max(start + 0.2, events[n + 1].get("tStartMs", 0) / 1000))
        timed: list[tuple[float, str]] = []
        for s in e["segs"]:
            text = re.sub(r"\[[^\]]*\]|\([A-Z ]+\)|>>+|♪", " ", s.get("utf8", ""))
            words = text.split()
            at = start + s.get("tOffsetMs", 0) / 1000
            if len(e["segs"]) == 1 and words:
                step = max(0.05, (end - start) / len(words))
                timed += [(start + i * step, w) for i, w in enumerate(words)]
            else:
                timed += [(at, w) for w in words]
        for i, (at, w) in enumerate(timed):
            stop = timed[i + 1][0] if i + 1 < len(timed) else end
            out.append((round(at, 2), round(max(at + 0.05, min(stop, at + 1.5)), 2), w))
    return out


def quiet_caps(words: list[Word]) -> list[Word]:
    """Captions typed all in capitals, as live captioners do, in sentence case. (Names lose their
    capital; the writer puts those back, and quotes are checked without regard to case.)"""
    out, new = [], True
    for i, (a, z, w) in enumerate(words):
        # Looked at around each word: captioners change over, and so does the style
        near = "".join(x[2] for x in words[max(0, i - 12):i + 13])
        if sum(c.isupper() for c in near) < 0.6 * max(1, sum(c.isalpha() for c in near)):
            out.append((a, z, w))
            new = w.endswith((".", "?", "!"))
            continue
        t = w.lower()
        if new or re.match(r"i(\W|$)", t):
            t = t[:1].upper() + t[1:]
        new = w.endswith((".", "?", "!"))
        out.append((a, z, t))
    return out


def youtube_info(vid: str) -> dict:
    try:
        with _ydl(skip_download=True) as y:
            info = y.extract_info(_youtube_url(vid), download=False)
            track, words = pick_track(info), []
            try:
                words = quiet_caps(caption_words(json.loads(y.urlopen(track[0]).read()))) if track else []
            except Exception as e:  # noqa: BLE001  (YouTube limits caption requests: the sound can still be heard)
                print(f"captions of {vid}: {_youtube_error(e)}", flush=True)
    except ValueError:
        raise
    except Exception as e:  # noqa: BLE001  (yt-dlp raises many kinds)
        raise ValueError(f"YouTube wouldn't give the video: {_youtube_error(e)}") from e
    if info.get("is_live"):
        raise ValueError("That video is live; try again when it has ended")
    return {"info": info, "words": words, "language": track[1] if track else None}


# Direct files first: a stretch of a streamed (HLS) format takes minutes, and can lose its picture
_DIRECT = "[protocol^=http][protocol!*=m3u8][protocol!*=dash]"
VIDEO_FORMAT = "/".join([
    f"bv*[height<=1080][ext=mp4]{_DIRECT}+ba[ext=m4a]{_DIRECT}",
    f"bv*[height<=1080]{_DIRECT}+ba{_DIRECT}",
    f"b[height<=1080]{_DIRECT}",
    "bv*[height<=1080]+ba/b[height<=1080]/b",
])


def _download(vid: str, dest: Path, span: tuple[float, float] | None = None, audio_only: bool = False) -> Path:
    from yt_dlp.utils import download_range_func

    fmt = "ba[ext=m4a]/ba/b" if audio_only else VIDEO_FORMAT
    opts: dict = {"format": fmt, "outtmpl": f"{dest.with_suffix('')}.%(ext)s"}
    if not audio_only:
        opts["merge_output_format"] = "mp4"
    if span:
        # Keyframes are made at the cuts, or the clip would start early and every time be off
        opts |= {"download_ranges": download_range_func(None, [span]), "force_keyframes_at_cuts": True}
    for f in dest.parent.glob(dest.stem + ".*"):
        f.unlink()
    with _ydl(**opts) as y:
        y.download([_youtube_url(vid)])
    got = sorted((f for f in dest.parent.glob(dest.stem + ".*") if f.suffix != ".part"), key=lambda f: f.stat().st_size, reverse=True)
    if not got:
        raise RuntimeError("the download gave no file")
    if audio_only:
        return got[0]
    from .js.video.common import probe

    for f in got:
        info = probe(f)
        if info["has_video"] and info["has_audio"]:
            return f
    raise RuntimeError("the download came without its picture or sound")


def fetch_range(vid: str, a: float, z: float, tmp: Path) -> tuple[Path, float]:
    """(file, the video time it starts at): just that stretch, tried three times; if YouTube keeps
    refusing ranges, the whole video once for this job."""
    whole = next(iter(tmp.glob("whole.*")), None)
    if whole:
        return whole, 0.0
    last: Exception | None = None
    for attempt in range(3):
        try:
            return _download(vid, tmp / "range.mp4", (a, z)), a
        except Exception as e:  # noqa: BLE001  (googlevideo hiccups are usually gone a moment later)
            last = e
            time.sleep(3 * (attempt + 1))
    try:
        return _download(vid, tmp / "whole.mp4"), 0.0
    except Exception as e:  # noqa: BLE001
        raise RuntimeError(f"YouTube wouldn't give the video ({_youtube_error(last or e)})") from e


# --- Hearing a recording -----------------------------------------------------------------------

def _speech_wav(src: Path, dest: Path, start: float | None = None, dur: float | None = None) -> Path:
    cut = [*(["-ss", f"{start:.3f}"] if start else []), *(["-t", f"{dur:.3f}"] if dur else [])]
    done = subprocess.run(["ffmpeg", "-y", "-v", "error", *cut, "-i", str(src), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(dest)], capture_output=True, text=True, timeout=1800)
    if done.returncode or not dest.exists() or dest.stat().st_size < 3200:
        raise ValueError("There's no sound in that recording" if not done.stderr or "does not contain any stream" in done.stderr else f"ffmpeg couldn't read the sound: {done.stderr[-200:]}")
    return dest


def pieces(wav: Path, length: float = PIECE) -> list[tuple[float, float]]:
    """(start, end) of pieces of about `length` seconds, each ending at a quiet moment so no word
    is cut in two."""
    import soundfile as sf

    out, at = [], 0.0
    with sf.SoundFile(str(wav)) as f:
        sr, total = f.samplerate, f.frames / f.samplerate
        while total - at > length * 1.25:
            look = min(20.0, length / 3)
            f.seek(int((at + length - look) * sr))
            x = f.read(int(look * sr), dtype="float32")
            hop = int(sr * 0.1)
            loud = np.array([np.abs(x[i:i + hop * 3]).mean() for i in range(0, len(x) - hop * 3, hop)])
            end = at + length - look + (int(loud.argmin()) * hop + hop * 1.5) / sr
            out.append((at, end))
            at = end
        out.append((at, total))
    return out


def whole_words(heard: list[dict], offset: float = 0.0) -> list[Word]:
    """Whisper's words, with the pieces it splits off ("50" ",000", "60" "%") joined back on."""
    out: list[Word] = []
    for w in heard:
        a, z, t = float(w["start"]) + offset, float(w["end"]) + offset, str(w.get("text") or "").strip()
        if out and re.match(r"[,.]\d|%|['’]\w|-\w|[,.!?;:]+$", t):
            out[-1] = (out[-1][0], z, out[-1][2] + t)
        elif re.search(r"\w", t):
            out.append((a, z, t))
    return out


def hear(src: Path, voice_url: str | None, tmp: Path, progress: Progress = lambda t: None, cancelled: Callable[[], bool] = lambda: False, length: float = PIECE) -> list[Word]:
    if not voice_url:
        raise ValueError("This needs Whisper in the voice service (VOICE_URL)")
    wav = _speech_wav(src, tmp / "speech.wav")
    parts = pieces(wav, length)
    if parts[-1][1] > MAX_SECONDS:
        raise ValueError("Recordings can be at most 3 hours long")
    out: list[Word] = []
    for i, (a, z) in enumerate(parts):
        if cancelled():
            raise InterruptedError
        progress(f"listening to part {i + 1} of {len(parts)}" if len(parts) > 1 else "listening to the recording")
        piece = wav if len(parts) == 1 else _speech_wav(wav, tmp / "piece.wav", a, z - a)
        out += whole_words(transcribe_words(voice_url, piece), a)
    return out


def passages(words: list[Word], low: int = 45, high: int = 110) -> list[dict]:
    """Numbered passages of roughly half a minute, ending where a sentence or a pause does.
    Automatic captions have no punctuation, so there only pauses count."""
    out: list[dict] = []
    cur: list[Word] = []

    def close() -> None:
        nonlocal cur
        if cur:
            out.append({"id": f"s{len(out) + 1}", "start": round(cur[0][0], 2), "end": round(cur[-1][1], 2), "text": " ".join(w[2] for w in cur)})
        cur = []

    for i, w in enumerate(words):
        cur.append(w)
        gap = words[i + 1][0] - w[1] if i + 1 < len(words) else 0
        if len(cur) >= high or (len(cur) >= low and (w[2].endswith((".", "?", "!")) or gap > 0.7)) or gap > 8:
            close()
    if cur and out and len(cur) < 12 and cur[0][0] - out[-1]["end"] < 3:  # a few last words join the passage before
        out[-1].update(end=round(cur[-1][1], 2), text=out[-1]["text"] + " " + " ".join(w[2] for w in cur))
        cur = []
    close()
    return out


def transcript_file(data: Path, jid: str) -> Path:
    if not JOB_ID.match(jid):
        raise ValueError("Transcript not found")
    return data / "transcripts" / f"{jid}.json"


def transcript(p: dict, data: Path, voice_url: str | None, jid: str, progress: Progress, cancelled: Callable[[], bool]) -> dict:
    """Runs a "recording" job. The passages go to a file of their own: the job list is written
    again at every step of every job, so they don't belong in it."""
    # The recording's own title goes in the transcript; "title" in the request only names the job
    about = ""
    title, author, language, duration, by = "", "", None, 0.0, "whisper"
    with tempfile.TemporaryDirectory(prefix="mc-recording-") as td:
        tmp = Path(td)
        if p.get("youtube"):
            progress("asking YouTube for the captions")
            got = youtube_info(str(p["youtube"]))
            info, words, language = got["info"], got["words"], got["language"]
            title = str(info.get("title") or "YouTube video")[:200]
            # Names are spelled right in a video's description, where Whisper has to guess
            about = re.sub(r"\s+", " ", re.sub(r"https?://\S+", "", str(info.get("description") or ""))).strip()[:900]
            author, duration = str(info.get("channel") or info.get("uploader") or "")[:120], float(info.get("duration") or 0)
            if duration > MAX_SECONDS:
                raise ValueError("Recordings can be at most 3 hours long")
            by = "captions"
            # Whisper usually hears far more than captions hold, but the voice service's knows only English
            english = str(info.get("language") or language or "en").split("-")[0] == "en"
            if len(words) < 20 or (p.get("listen") is True and voice_url and english):
                if not english:
                    raise ValueError("That video has no captions, and listening to it only works in English")
                progress("downloading the sound" if len(words) >= 20 else "no captions, so downloading the sound")
                try:
                    src = _download(str(p["youtube"]), tmp / "sound.m4a", audio_only=True)
                except Exception as e:  # noqa: BLE001
                    if len(words) < 20:
                        raise ValueError(f"YouTube wouldn't give the video's sound: {_youtube_error(e)}") from e
                    src = None
                if src:
                    words, by = hear(src, voice_url, tmp, progress, cancelled), "whisper"
        else:
            src = media_path(str(p["media"]), data)
            title = src.stem.replace("-", " ")
            words = hear(src, voice_url, tmp, progress, cancelled)
        duration = duration or (words[-1][1] if words else 0.0)
    if len(words) < 20:
        raise ValueError("Almost no speech was found in that recording")
    secs = passages(words)
    write_json(transcript_file(data, jid), {"title": title, "author": author, "language": str(info.get("language") or language or "") if p.get("youtube") else None, "duration": round(duration, 1), "by": by, "about": about, "passages": secs})
    return {"message": f"{len(words):,} words from {ts(duration)} of “{title}” ({'its captions' if by == 'captions' else 'heard by Whisper'})", "files": [], "transcript": jid}


# --- Clips -----------------------------------------------------------------------------------------

def ts(t: float) -> str:
    h, rem = divmod(int(round(t)), 3600)
    return f"{h}:{rem // 60:02d}:{rem % 60:02d}" if h else f"{rem // 60}:{rem % 60:02d}"


def snap(words: list[Word], a: float, z: float) -> tuple[float, float]:
    """Moves a clip's edges to the nearest sentence start and end within a few seconds; without
    punctuation, to the nearest word, so it never starts or stops inside one."""
    if not words:
        return a, z
    ended = (".", "?", "!", ".”", "?”", "!”", '."', '?"', '!"')
    starts = ([words[0][0]] if words[0][0] > PAD / 2 else []) + [w[0] for before, w in zip(words, words[1:]) if before[2].endswith(ended)]
    ends = [w[1] for w in words if w[2].endswith(ended)]

    def near(options: list[float], t: float, every: list[float]) -> float:
        best = min(options, key=lambda x: abs(x - t), default=None)
        return best if best is not None and abs(best - t) <= SNAP else min(every, key=lambda x: abs(x - t))

    na = near(starts, a, [w[0] for w in words])
    nz = near([e for e in ends if e > na + MIN_CLIP], z, [w[1] for w in words])
    if nz < na + MIN_CLIP:
        nz = max(z, na + MIN_CLIP)
    # A breath after the last word, but never into the next one
    after = next((w[0] for w in words if w[0] >= nz - 0.01), nz + 0.35)
    return max(0.0, na - 0.05), nz + max(0.05, min(0.35, after - nz - 0.03))


def _with_hook(ass: Path | None, hook: str, size: tuple[int, int], dur: float, dest: Path) -> Path | None:
    """Adds the hook as a boxed headline at the top for the whole clip."""
    from .js.video import caption_styles as cs

    hook = " ".join(hook.split())[:120]
    if not hook:
        return ass
    w, h = size
    base = min(w, h)
    fs = base * (0.066 if h > w else 0.052)
    style = f"Style: Hook,{cs.FONT},{fs:.0f},&H00FFFFFF,&H00FFFFFF,&HC0141414,&HC0141414,-1,0,0,0,100,100,0,0,3,{base * 0.02:.1f},0,8,90,90,{h * (0.09 if h > w else 0.06):.0f},1"
    line = f"Dialogue: 1,{cs._ts(0)},{cs._ts(dur)},Hook,,0,0,0,,{{\\fad(250,0)}}{cs._esc(hook)}"
    if ass is None:
        body = (
            f"[Script Info]\nScriptType: v4.00+\nWrapStyle: 0\nScaledBorderAndShadow: yes\nPlayResX: {w}\nPlayResY: {h}\n\n[V4+ Styles]\n"
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
            f"{style}\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
        )
    else:
        body = re.sub(r"(Style: Main[^\n]*\n)", lambda m: m.group(1) + style + "\n", ass.read_text(encoding="utf-8"), count=1)
    dest.write_text(body.rstrip("\n") + "\n" + line + "\n", encoding="utf-8")
    return dest


def render_clip(src: Path, start: float, dur: float, words: list[Word], aspect: str, captions: str, hook: str, dest: Path, has_video: bool, tmp: Path) -> Path:
    from .js.video import caption_styles as cs
    from .js.video import captions as cap
    from .js.video.common import FPS, ass_path, render, size_of

    w, h = size_of(aspect)
    inputs = ["-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", str(src)]
    if has_video:
        graph = [
            "[0:v]split[a][b]",
            f"[a]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},gblur=sigma=30,eq=brightness=-0.25[bg]",
            f"[b]scale={w}:{h}:force_original_aspect_ratio=decrease[fg]",
            f"[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,fps={FPS}[v0]",
        ]
    else:  # sound only: its waveform on a plain background
        inputs += ["-f", "lavfi", "-t", f"{dur:.3f}", "-i", f"color=c=0x17212B:s={w}x{h}:r={FPS}"]
        graph = [
            "[0:a]asplit[aw][ap]",
            f"[aw]showwaves=s={w - 160}x{h // 4}:mode=cline:colors=0xf4b740:scale=sqrt:draw=full:rate={FPS},format=rgba[wv]",
            "[1:v][wv]overlay=80:(H-h)/2,setsar=1[v0]",
        ]
    v = "v0"
    # Only words that begin inside the clip, not the tail of the sentence before it
    said = [(max(0.0, a - start), min(dur, b - start), t) for a, b, t in words if start - 0.06 <= a < start + dur - 0.1]
    ass = None
    if captions != "none" and said:
        ass = cs.write(said, tmp / f"{dest.stem}.ass", (w, h), captions)
        cap.write_srt(cap.cues_from_whisper([{"start": a, "end": b, "text": t, "words": [{"start": a, "end": b, "word": " " + t}]} for a, b, t in said]), dest.with_suffix(".srt"))
    ass = _with_hook(ass, hook, (w, h), dur, tmp / f"{dest.stem}-hook.ass")
    if ass:
        graph.append(f"[{v}]ass={ass_path(ass)}[cv]")
        v = "cv"
    graph.append(f"[{v}]fade=t=in:st=0:d=0.25,fade=t=out:st={max(0, dur - 0.3):.2f}:d=0.3[vf]")
    graph.append(("[0:a]" if has_video else "[ap]") + f"loudnorm=I=-14:TP=-1:LRA=11,afade=t=in:st=0:d=0.05,afade=t=out:st={max(0, dur - 0.2):.2f}:d=0.2[af]")
    return render(inputs, ";".join(graph), "vf", dest, "af", extra=["-t", f"{dur:.3f}"])


def cut(p: dict, data: Path, voice_url: str | None, out: Path, progress: Progress, cancelled: Callable[[], bool]) -> dict:
    """Runs a "clips" job."""
    from .js.video.common import probe

    clips, aspects = p["clips"], list(dict.fromkeys(p.get("aspects") or ["9:16"]))
    captions, hooks = p.get("captions") or "highlight", p.get("hook", True) is not False
    made, notes, files = [], [], []
    with tempfile.TemporaryDirectory(prefix="mc-clips-") as td:
        tmp = Path(td)
        for k, c in enumerate(clips, 1):
            if cancelled():
                raise InterruptedError
            n = int(c.get("n") or k)
            a, z = float(c["start"]), float(c["end"])
            step = f"clip {k} of {len(clips)}"
            progress(f"{step}: getting the footage")
            if p.get("youtube"):
                src, offset = fetch_range(str(p["youtube"]), max(0.0, a - PAD), z + PAD, tmp)
            else:
                src, offset = media_path(str(p["media"]), data), 0.0
            info = probe(src)
            if not info["has_audio"]:
                raise ValueError("That recording has no sound")
            # An MP3's cover art looks like video to ffprobe, so go by the file type
            has_video = info["has_video"] and src.suffix.lower() not in AUDIO
            if a - offset >= info["duration"] - 1:
                notes.append(f"clip {n} starts after the recording ends, so it was left out")
                continue
            words: list[Word] = []
            begin = max(0.0, a - offset - PAD)
            if voice_url:
                progress(f"{step}: listening for where sentences start and end")
                heard = transcribe_words(voice_url, _speech_wav(src, tmp / "clip.wav", begin, z - a + 2 * PAD))
                words = whole_words(heard, begin)
            elif captions != "none":
                notes.append("no captions: the voice service isn't set up")
            sa, sz = snap(words, a - offset, z - offset)
            dur = max(MIN_CLIP, min(sz, info["duration"]) - sa)
            for asp in aspects:
                if cancelled():
                    raise InterruptedError
                progress(f"{step}: making the {asp} video")
                dest = out / f"{n:02d}-{slug(str(c.get('title') or ''), 'clip')}-{asp.replace(':', 'x')}.mp4"
                render_clip(src, sa, dur, words, asp, captions, str(c.get("hook") or "") if hooks else "", dest, has_video, tmp)
                rel = str(dest.relative_to(data))
                files += [rel, *([str(dest.with_suffix(".srt").relative_to(data))] if dest.with_suffix(".srt").exists() else [])]
                made.append({"n": n, "aspect": asp, "file": rel, "start": round(sa + offset, 2), "end": round(sa + offset + dur, 2)})
    if not made:
        raise ValueError("; ".join(notes) or "No clips were made")
    text = f"{len(made)} clip video{'s' if len(made) != 1 else ''} made"
    return {"message": text + (f" ({'; '.join(dict.fromkeys(notes))})" if notes else ""), "files": files, "clips": made}
