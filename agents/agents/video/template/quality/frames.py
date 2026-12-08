"""Decodes videos into small grayscale frames and measures what's on them, for the quality scripts.

The measurements follow huashu-art-motion's film gate: frames are analyzed at ANALYSIS_FPS and
ANALYSIS_WIDTH pixels wide, a frame pair "changes" by the mean absolute difference of its gray
levels, and a frame is blank when almost none of its pixels sit on an edge, which keeps thin lines
on a black background from counting as blank.
"""

import json
import subprocess

import cv2
import numpy as np

ANALYSIS_FPS = 12
ANALYSIS_WIDTH = 320

BLANK_GRADIENT = 24
BLANK_EDGE_FRACTION = 0.002
STILL_DIFFERENCE = 0.3
FAST_DIFFERENCE = 9.0
CUT_DIFFERENCE = 8.0
CUT_NEIGHBORS = 6


def probe(path):
    output = subprocess.check_output(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height:format=duration", "-of", "json", path,
        ]
    )
    info = json.loads(output)
    stream = info["streams"][0]

    return int(stream["width"]), int(stream["height"]), float(info["format"].get("duration") or 0)


def decode_gray(path, fps=ANALYSIS_FPS, width=ANALYSIS_WIDTH):
    source_width, source_height, _ = probe(path)
    height = int(round(source_height * width / source_width / 2) * 2)

    raw = subprocess.check_output(
        [
            "ffmpeg", "-v", "error", "-i", path,
            "-vf", f"fps={fps},scale={width}:{height}:flags=area",
            "-pix_fmt", "gray", "-f", "rawvideo", "-",
        ]
    )
    count = len(raw) // (width * height)

    return np.frombuffer(raw[: count * width * height], np.uint8).reshape(count, height, width)


def decode_rgb(path, fps, width):
    source_width, source_height, _ = probe(path)
    height = max(2, int(round(source_height * width / source_width / 2)) * 2)

    raw = subprocess.check_output(
        [
            "ffmpeg", "-v", "error", "-i", path,
            "-vf", f"fps={fps},scale={width}:{height}",
            "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
        ]
    )

    return np.frombuffer(raw, np.uint8).reshape(-1, height, width, 3)


def frame_at(path, seconds):
    """Decodes the full-resolution RGB frame shown at `seconds`, or None past the end."""

    width, height, _ = probe(path)
    raw = subprocess.run(
        [
            "ffmpeg", "-v", "error", "-ss", f"{seconds:.3f}", "-i", path,
            "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
        ],
        capture_output=True,
        check=True,
    ).stdout

    if len(raw) < width * height * 3:
        return None

    return np.frombuffer(raw[: width * height * 3], np.uint8).reshape(height, width, 3)


def pair_differences(frames):
    signed = frames.astype(np.int16)
    return np.abs(signed[1:] - signed[:-1]).mean(axis=(1, 2))


def cut_mask(differences):
    """Marks frame pairs that change abruptly compared with their neighbors, like a hard cut."""

    cuts = np.zeros(len(differences), bool)

    for index, difference in enumerate(differences):
        neighbors = np.concatenate(
            [
                differences[max(0, index - CUT_NEIGHBORS) : index],
                differences[index + 1 : index + 1 + CUT_NEIGHBORS],
            ]
        )
        median = np.median(neighbors) if len(neighbors) else 0
        cuts[index] = difference >= max(CUT_DIFFERENCE, 3 * median + 2)

    return cuts


def blank_mask(frames):
    def is_blank(frame):
        gradient = np.hypot(
            cv2.Sobel(frame, cv2.CV_32F, 1, 0), cv2.Sobel(frame, cv2.CV_32F, 0, 1)
        )
        return (gradient > BLANK_GRADIENT).mean() < BLANK_EDGE_FRACTION

    return np.array([is_blank(frame) for frame in frames], bool)


def runs(mask, fps=ANALYSIS_FPS):
    """Lists the stretches where `mask` holds, as [start, end] in seconds."""

    found, start = [], None

    for index, value in enumerate(list(mask) + [False]):
        if value and start is None:
            start = index
        elif not value and start is not None:
            found.append([round(start / fps, 2), round(index / fps, 2)])
            start = None

    return found


def longest_run_seconds(mask, fps=ANALYSIS_FPS):
    return max((end - start for start, end in runs(mask, fps)), default=0.0)
