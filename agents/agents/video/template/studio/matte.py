"""Cuts the speaker out of a shot's frames, for text behind them and backgrounds treated around them.

matte_worker.py mattes the source in the background, in chunks of CHUNK_FRAMES frames kept under
edit/matte. `cutout` asks it for a shot's chunks, waits for them, and writes beside the shot's plate,
frame for frame with it: cutout.webm (the speaker over transparency, VP9 with alpha, which Chrome
plays in a <video>), matte.mp4 (the matte in gray, for ffmpeg), and subject.json (where the speaker
is over time).
"""

import os
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

from common import (
    ANALYSIS,
    FPS,
    HOME,
    MATTES,
    SOURCE,
    base_info,
    fail,
    load_shot,
    read_json,
    require_footage,
    require_own_frames,
    shot_dir,
    write_json,
)

CHUNK_FRAMES = 60
MATTE_CRF = 12
CUTOUT_CRF = 18
SUBJECT_ALPHA = 0.5
BACKGROUND_SECONDS = 150
WAIT_SECONDS_PER_FRAME = 0.6
MIN_WAIT_SECONDS = 120

REQUESTS = MATTES / "requests"
PID_FILE = MATTES / "worker.pid"
LOG_FILE = MATTES / "worker.log"


def chunk_file(index):
    return MATTES / f"chunk-{index:05d}.mp4"


def chunk_report(index):
    return MATTES / f"chunk-{index:05d}.json"


def source_frames():
    return int(round(read_json(ANALYSIS)["durationSeconds"] * FPS))


def decode(path, first, count, pixel_format, channels, size):
    """Yields `count` frames of a constant-frame-rate video from frame `first`, as arrays."""

    width, height = size
    decoder = subprocess.Popen(
        [
            "ffmpeg", "-v", "error", "-ss", f"{max(0.0, (first - 0.25) / FPS):.5f}", "-i", str(path),
            "-frames:v", str(count), "-pix_fmt", pixel_format, "-f", "rawvideo", "-",
        ],
        stdout=subprocess.PIPE,
    )
    frame_bytes = width * height * channels

    try:
        while chunk := decoder.stdout.read(frame_bytes):
            if len(chunk) < frame_bytes:
                break

            shape = (height, width, channels) if channels > 1 else (height, width)

            yield np.frombuffer(chunk, np.uint8).reshape(shape)
    finally:
        decoder.kill()
        decoder.wait()


def worker_running():
    try:
        os.kill(int(PID_FILE.read_text()), 0)
    except (FileNotFoundError, ValueError, ProcessLookupError):
        return False

    return True


def start_worker(fill=False):
    """Starts the matting worker in the background unless one is already running."""

    REQUESTS.mkdir(parents=True, exist_ok=True)

    if worker_running():
        return

    log = open(LOG_FILE, "a")
    worker = subprocess.Popen(
        [sys.executable, str(Path(__file__).with_name("matte_worker.py")), *(["--fill"] if fill else [])],
        cwd=HOME,
        stdout=log,
        stderr=log,
        stdin=subprocess.DEVNULL,
        start_new_session=True,
    )

    PID_FILE.write_text(str(worker.pid))


def source_spans(start, end):
    """Maps a span of the base to the runs of source frames it shows, as (first frame, frame count)."""

    spans = []
    offset = 0.0

    for kept_start, kept_end in base_info()["keep"]:
        length = kept_end - kept_start
        overlap_start, overlap_end = max(start, offset), min(end, offset + length)

        if overlap_end > overlap_start:
            first = int(round((kept_start + overlap_start - offset) * FPS))
            spans.append((first, int(round((overlap_end - overlap_start) * FPS))))

        offset += length

    return spans


def wait_for(chunks):
    frames = len(chunks) * CHUNK_FRAMES
    deadline = time.monotonic() + max(MIN_WAIT_SECONDS, frames * WAIT_SECONDS_PER_FRAME)

    while any(not chunk_file(index).exists() for index in chunks):
        if time.monotonic() > deadline:
            fail(f"Matting timed out. The end of its log:\n{LOG_FILE.read_text()[-800:] if LOG_FILE.exists() else ''}")

        start_worker()
        time.sleep(0.5)


def matte_frames(first, count, size):
    """Yields the matte of `count` source frames from frame `first`, read from the chunks that hold them."""

    position = first

    while position < first + count:
        index = position // CHUNK_FRAMES
        skip = position - index * CHUNK_FRAMES
        take = min(CHUNK_FRAMES - skip, first + count - position)

        yield from decode(chunk_file(index), skip, take, "gray", 1, size)

        position += take


def subject_track(spans, shot_start):
    """Collects where the speaker is over a shot, in seconds of the shot, from the chunks' reports."""

    track = []
    elapsed = 0

    for first, count in spans:
        for index in range(first // CHUNK_FRAMES, (first + count - 1) // CHUNK_FRAMES + 1):
            for sample in read_json(chunk_report(index))["boxes"]:
                if first <= sample["frame"] < first + count and sample["box"]:
                    track.append({"t": round((elapsed + sample["frame"] - first) / FPS, 3), "box": sample["box"]})

        elapsed += count

    return track


def cutout(shot_id):
    """Writes a shot's cutout.webm, matte.mp4 and subject.json, matting its frames first if needed."""

    require_footage("cut out")

    shot = load_shot(shot_id)
    directory = shot_dir(shot_id)

    require_own_frames(shot, "cut out")
    spans = source_spans(shot["start"], shot["end"])
    chunks = sorted({index for first, count in spans for index in range(first // CHUNK_FRAMES, (first + count - 1) // CHUNK_FRAMES + 1)})
    size = (shot["width"], shot["height"])
    started = time.monotonic()

    REQUESTS.mkdir(parents=True, exist_ok=True)
    (REQUESTS / f"{chunks[0]}-{chunks[-1]}").touch()
    start_worker()
    wait_for(chunks)

    raw = ["-f", "rawvideo", "-s", f"{size[0]}x{size[1]}", "-r", str(FPS)]
    cutout_encoder = subprocess.Popen(
        [
            "ffmpeg", "-v", "error", "-y", *raw, "-pix_fmt", "rgba", "-i", "-",
            "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-crf", str(CUTOUT_CRF), "-b:v", "0",
            "-deadline", "realtime", "-cpu-used", "6", "-row-mt", "1", "-g", str(FPS), "-auto-alt-ref", "0",
            "-metadata:s:v:0", "alpha_mode=1", "-an", str(directory / "cutout.webm"),
        ],
        stdin=subprocess.PIPE,
    )
    matte_encoder = subprocess.Popen(
        [
            "ffmpeg", "-v", "error", "-y", *raw, "-pix_fmt", "gray", "-i", "-",
            "-vf", "format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", str(MATTE_CRF), "-g", str(FPS),
            str(directory / "matte.mp4"),
        ],
        stdin=subprocess.PIPE,
    )
    frames = 0

    for first, count in spans:
        for frame, alpha in zip(decode(SOURCE, first, count, "rgb24", 3, size), matte_frames(first, count, size)):
            cutout_encoder.stdin.write(np.dstack([frame, alpha]).tobytes())
            matte_encoder.stdin.write(alpha.tobytes())
            frames += 1

    for encoder in (cutout_encoder, matte_encoder):
        encoder.stdin.close()
        encoder.wait()

    track = subject_track(spans, shot["start"])
    coverage = float(np.mean([read_json(chunk_report(index))["coverage"] for index in chunks]))

    write_json(directory / "subject.json", track)
    write_json(directory / "shot.json", {**shot, "matte": True})

    if frames != shot["frames"]:
        fail(f"The cutout has {frames} frames but the shot has {shot['frames']}; run `vid new {shot_id} --force` and matte again")

    print(f"Wrote cutout.webm, matte.mp4 and subject.json for {shot_id}: {frames} frames in {time.monotonic() - started:.0f}s.")
    print(describe_subject(track, coverage, size))


def describe_subject(track, coverage, size):
    if not track:
        return "No one was found in these frames, so the cutout is empty. Don't layer anything behind the speaker here."

    boxes = np.array([sample["box"] for sample in track])
    left, top, right, bottom = boxes[:, 0].min(), boxes[:, 1].min(), boxes[:, 2].max(), boxes[:, 3].max()
    notes = [
        f"The speaker covers {coverage:.0%} of the frame, within x {left}-{right}, y {top}-{bottom} of {size[0]}x{size[1]}.",
        f"Their head tops out between y {boxes[:, 1].min()} and y {boxes[:, 1].max()}.",
    ]

    if coverage < 0.03:
        notes.append("That is very little: check a snapshot before relying on the cutout.")

    return " ".join(notes)


def progress():
    total = -(-source_frames() // CHUNK_FRAMES)
    done = sum(1 for index in range(total) if chunk_file(index).exists())

    return done, total, worker_running()
