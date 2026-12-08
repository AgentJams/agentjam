"""Mattes the source in the background, so a cutout is usually ready by the time a shot needs it.

One worker runs at a time. It mattes the source with Robust Video Matting in chunks of CHUNK_FRAMES,
at the footage's own resolution: the network sees it at INNER_PIXELS on its short side and its guided
filter refines the edge at full size. Each matte is choked by CHOKE_PIXELS, feathered, and blended
with the frame before where nothing moved, so the edge neither fringes nor shimmers. Chunks a shot
asked for come first, then the rest of the source when started with --fill.

Usage: python studio/matte_worker.py [--fill]
"""

import os
import subprocess
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort

from common import FPS, MATTES, SOURCE, probe, write_json
from matte import (
    CHUNK_FRAMES,
    MATTE_CRF,
    PID_FILE,
    REQUESTS,
    SUBJECT_ALPHA,
    chunk_file,
    chunk_report,
    decode,
    source_frames,
)

# INVARIANT: matches PERCEPTION_MODEL_DIR and MATTE_MODEL_FILE in src/sandbox/constants.ts.
MODEL = Path(os.environ.get("VID_MATTE_MODEL", "/opt/models/rvm_mobilenetv3_fp32.onnx"))

WARM_UP_FRAMES = 12
INNER_PIXELS = 432
CHOKE_PIXELS = 1
FEATHER_SIGMA = 1.2
STILL_ALPHA_CHANGE = 0.08
BOX_EVERY_FRAMES = 6
IDLE_SECONDS = 20


def refine(alpha, previous):
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * CHOKE_PIXELS + 1, 2 * CHOKE_PIXELS + 1))
    soft = cv2.GaussianBlur(cv2.erode(alpha, kernel), (0, 0), FEATHER_SIGMA)

    if previous is None:
        return soft

    still = np.abs(soft - previous) < STILL_ALPHA_CHANGE

    return np.where(still, (soft + previous) / 2, soft)


def subject_box(alpha):
    rows = np.where((alpha > SUBJECT_ALPHA).any(axis=1))[0]
    columns = np.where((alpha > SUBJECT_ALPHA).any(axis=0))[0]

    if not len(rows) or not len(columns):
        return None

    return [int(columns[0]), int(rows[0]), int(columns[-1]) + 1, int(rows[-1]) + 1]


class Matter:
    """Runs the matting network over consecutive frames, carrying its memory from one to the next."""

    def __init__(self, size):
        options = ort.SessionOptions()
        options.intra_op_num_threads = max(2, (os.cpu_count() or 4) // 2)

        self.session = ort.InferenceSession(str(MODEL), options, providers=["CPUExecutionProvider"])
        self.ratio = np.array([min(1.0, INNER_PIXELS / min(size))], np.float32)
        self.forget()

    def forget(self):
        self.state = [np.zeros((1, 1, 1, 1), np.float32)] * 4
        self.previous = None
        self.next_frame = None

    def matte(self, frame):
        source = (frame.astype(np.float32) / 255).transpose(2, 0, 1)[None]
        _, alpha, *self.state = self.session.run(
            None,
            {
                "src": source,
                "r1i": self.state[0], "r2i": self.state[1], "r3i": self.state[2], "r4i": self.state[3],
                "downsample_ratio": self.ratio,
            },
        )
        self.previous = refine(np.clip(alpha[0, 0], 0, 1), self.previous)

        return self.previous


def matte_chunk(matter, index, size, total_frames):
    """Mattes one chunk of the source, warming the network up on the frames before it unless it just did them."""

    first = index * CHUNK_FRAMES
    count = min(CHUNK_FRAMES, total_frames - first)
    warm_up = 0 if matter.next_frame == first else min(WARM_UP_FRAMES, first)

    if warm_up or first == 0:
        matter.forget()

    width, height = size
    partial = MATTES / f"chunk-{index:05d}.partial.mp4"
    encoder = subprocess.Popen(
        [
            "ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{width}x{height}", "-r", str(FPS), "-i", "-",
            "-vf", "format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", str(MATTE_CRF), "-g", str(FPS), str(partial),
        ],
        stdin=subprocess.PIPE,
    )
    boxes = []
    coverages = []

    for offset, frame in enumerate(decode(SOURCE, first - warm_up, count + warm_up, "rgb24", 3, size)):
        alpha = matter.matte(frame)

        if offset < warm_up:
            continue

        encoder.stdin.write((alpha * 255).astype(np.uint8).tobytes())
        coverages.append(float((alpha > SUBJECT_ALPHA).mean()))

        if (offset - warm_up) % BOX_EVERY_FRAMES == 0:
            boxes.append({"frame": first + offset - warm_up, "box": subject_box(alpha)})

    encoder.stdin.close()
    encoder.wait()
    matter.next_frame = first + count

    write_json(chunk_report(index), {"frames": len(coverages), "coverage": round(float(np.mean(coverages or [0])), 4), "boxes": boxes})
    partial.rename(chunk_file(index))


def requested_chunks():
    wanted = []

    for request in sorted(REQUESTS.glob("*"), key=lambda path: path.stat().st_mtime, reverse=True):
        first, last = (int(part) for part in request.name.split("-"))
        wanted.extend(range(first, last + 1))

    return wanted


def next_chunk(total_chunks, fill):
    missing = [index for index in requested_chunks() if index < total_chunks and not chunk_file(index).exists()]

    if missing:
        return missing[0]

    if fill:
        return next((index for index in range(total_chunks) if not chunk_file(index).exists()), None)

    return None


def work(fill):
    """Mattes requested chunks, then the rest of the source when filling, until none is left to do."""

    info = probe(SOURCE)
    size = (info["width"], info["height"])
    total_frames = source_frames()
    total_chunks = -(-total_frames // CHUNK_FRAMES)
    matter = Matter(size)
    idle_since = time.monotonic()

    while True:
        index = next_chunk(total_chunks, fill)

        if index is None:
            if time.monotonic() - idle_since > IDLE_SECONDS:
                return

            time.sleep(0.5)
            continue

        matte_chunk(matter, index, size, total_frames)
        idle_since = time.monotonic()


if __name__ == "__main__":
    try:
        work("--fill" in sys.argv)
    finally:
        PID_FILE.unlink(missing_ok=True)
