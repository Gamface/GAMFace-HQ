"""Whiteboard "being drawn" clips: a picture appears along its lines, with a hand and marker
following the pen, then holds finished for the rest of the scene.

The picture is split into small cells. Cells with ink are grouped into strokes (touching cells),
strokes are drawn in reading order, and each stroke is traced cell to cell (depth first, so it
follows the line). Only the ink appears while drawing, on clean paper; shading and colour fade
in once the lines are done.
"""

import subprocess
from pathlib import Path

import numpy as np

from ..audio import run
from .common import FPS
from .workflows import SAME

HAND_SVG = Path(__file__).resolve().parent / "assets" / "hand-marker.svg"
TIP = (0.0375, 0.0375)       # where the pen tip is in the hand picture (fraction of width, height)
MAX_DRAW_SECONDS = 6.0
DRAW_SHARE = 0.75           # at most this much of a scene is spent drawing


def _load_rgb(src: Path, w: int, h: int) -> np.ndarray:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(src), "-frames:v", "1",
         "-vf", f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}",
         "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        capture_output=True, timeout=120, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(h, w, 3).copy()


def _hand(height: int, cache: Path) -> np.ndarray | None:
    """The hand-and-marker picture as RGBA, rendered once per size."""
    if not HAND_SVG.exists():
        return None
    png = cache / f"hand-{height}.png"
    if not png.exists():
        # HQ: the studio container has Inkscape, not rsvg-convert
        run(["inkscape", str(HAND_SVG), "--export-type=png", f"--export-filename={png}",
             f"--export-height={height}"], timeout=120)
    from .characters import _read_rgba
    return _read_rgba(png)


def _strokes(cells: np.ndarray) -> list[list[tuple[int, int]]]:
    """Touching ink cells -> strokes, each an ordered path of (row, col)."""
    rows, cols = cells.shape
    seen = np.zeros_like(cells)
    starts = sorted(zip(*np.where(cells)), key=lambda rc: (rc[0] // max(1, rows // 6), rc[1], rc[0]))
    out = []
    for r0, c0 in starts:
        if seen[r0, c0]:
            continue
        path, stack = [], [(r0, c0)]
        seen[r0, c0] = True
        while stack:                         # depth first: keeps following the same line
            r, c = stack.pop()
            path.append((r, c))
            for dr, dc in ((1, 1), (1, 0), (1, -1), (0, -1), (-1, -1), (-1, 0), (-1, 1), (0, 1)):
                rr, cc = r + dr, c + dc
                if 0 <= rr < rows and 0 <= cc < cols and cells[rr, cc] and not seen[rr, cc]:
                    seen[rr, cc] = True
                    stack.append((rr, cc))
        out.append(path)
    return out


def draw_clip(src: Path, dest: Path, size: tuple[int, int], frames: int, transition: str = "cut",
              cache: Path | None = None, hand: bool = True) -> Path:
    w, h = size
    img = _load_rgb(src, w, h)
    cache = cache or dest.parent
    f32 = img.astype(np.float32)
    luma = f32 @ np.array([0.299, 0.587, 0.114], np.float32)
    paper = np.percentile(f32.reshape(-1, 3), 92, axis=0)                 # the lightest common colour
    pl = float(paper @ np.array([0.299, 0.587, 0.114]))
    ink = np.clip((pl - luma - 35) / 55, 0, 1)                            # soft-edged line strength

    cell = max(6, w // 160)
    gh, gw = -(-h // cell), -(-w // cell)
    pad = np.zeros((gh * cell, gw * cell), np.float32)
    pad[:h, :w] = ink
    cells = (pad.reshape(gh, cell, gw, cell) > 0.5).mean(axis=(1, 3)) > 0.03
    order = [rc for stroke in _strokes(cells) for rc in stroke]

    draw_frames = max(1, min(int(frames * DRAW_SHARE), int(MAX_DRAW_SECONDS * FPS))) if order else 0
    fade_frames = min(int(0.6 * FPS), max(0, frames - draw_frames - 1)) if order else 0
    when = np.full((gh, gw), 1 << 30, np.int32)                          # frame each cell is drawn
    for k, (r, c) in enumerate(order):
        when[r, c] = k * draw_frames // len(order)
    # a wide pen: each step also reveals the ink round it, so strokes come in as smooth bands, not dashes
    for _ in range(2):
        m = when.copy()
        m[1:] = np.minimum(m[1:], when[:-1])
        m[:-1] = np.minimum(m[:-1], when[1:])
        m[:, 1:] = np.minimum(m[:, 1:], when[:, :-1])
        m[:, :-1] = np.minimum(m[:, :-1], when[:, 1:])
        when = m
    when_px = np.repeat(np.repeat(when, cell, 0), cell, 1)[:h, :w]
    ink3 = ink[..., None]
    paper_img = np.broadcast_to(paper, f32.shape)
    lines = (paper_img * (1 - ink3) + f32 * ink3).astype(np.uint8)       # the finished line art
    hand_img = _hand(int(h * 0.42) // 2 * 2, cache) if hand and order else None
    tip_at = [None] * draw_frames
    for k, (r, c) in enumerate(order):
        tip_at[min(draw_frames - 1, k * draw_frames // len(order))] = (c * cell + cell // 2, r * cell + cell // 2)
    last_tip = None

    vf = ""
    dur = frames / FPS
    if transition in ("dip", "flash") and dur > 0.8:
        fd, col = (0.22, "black") if transition == "dip" else (0.12, "white")
        vf = f"fade=t=in:st=0:d={fd}:color={col},fade=t=out:st={dur - fd:.3f}:d={fd}:color={col},"
    proc = subprocess.Popen(
        ["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}",
         "-r", str(FPS), "-i", "-", "-vf", f"{vf}format=yuv420p,{SAME}", "-frames:v", str(frames),
         "-an", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-r", str(FPS), str(dest)],
        stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    blank = np.broadcast_to(paper.astype(np.uint8), img.shape)
    try:
        for f in range(frames):
            if f < draw_frames:
                frame = np.where((when_px <= f)[..., None], lines, blank)
                last_tip = tip_at[f] or last_tip
                if hand_img is not None and last_tip:
                    _overlay(frame, hand_img, *last_tip)
            elif f < draw_frames + fade_frames:                           # shading and colour fade in
                t = (f - draw_frames + 1) / (fade_frames + 1)
                frame = (lines * (1 - t) + f32 * t).astype(np.uint8)
            else:
                frame = img
            proc.stdin.write(np.ascontiguousarray(frame).tobytes())
        proc.stdin.close()
        err = proc.stderr.read().decode(errors="replace")
        if proc.wait(timeout=900) != 0:
            raise RuntimeError(f"ffmpeg failed drawing {src.name}: {err[-500:]}")
    except BaseException:
        proc.kill()
        raise
    return dest


def _overlay(frame: np.ndarray, rgba: np.ndarray, tip_x: int, tip_y: int) -> None:
    """Put the hand on the frame with its pen tip at (tip_x, tip_y); clipped at the edges."""
    hh, hw = rgba.shape[:2]
    x0, y0 = tip_x - int(hw * TIP[0]), tip_y - int(hh * TIP[1])
    H, W = frame.shape[:2]
    fx0, fy0, fx1, fy1 = max(0, x0), max(0, y0), min(W, x0 + hw), min(H, y0 + hh)
    if fx0 >= fx1 or fy0 >= fy1:
        return
    part = rgba[fy0 - y0:fy1 - y0, fx0 - x0:fx1 - x0].astype(np.float32)
    a = part[..., 3:4] / 255.0
    region = frame[fy0:fy1, fx0:fx1].astype(np.float32)
    frame[fy0:fy1, fx0:fx1] = (part[..., :3] * a + region * (1 - a)).astype(np.uint8)
