"""Measures a finished video: how much of it moves, blank stretches between scene changes, how much
of it is a blue-purple wash, and its loudness.

Ported from huashu-art-motion's film gate, minus its camera-motion and dissolve analysis, since
Manim scenes keep a fixed camera and the scene boundaries are known.

Usage: python quality/film_gate.py <video> <boundaries json> <output json>
"""

import json
import re
import subprocess
import sys

import numpy as np
from frames import (
    ANALYSIS_FPS,
    FAST_DIFFERENCE,
    STILL_DIFFERENCE,
    blank_mask,
    cut_mask,
    decode_gray,
    decode_rgb,
    longest_run_seconds,
    pair_differences,
    probe,
    runs,
)

EDGE_SECONDS = 0.5
BOUNDARY_SECONDS = 0.5

PALETTE_FPS = 2
PALETTE_WIDTH = 160
BLUE_PURPLE_HUE = (225, 300)
BLUE_PURPLE_MIN_SATURATION = 0.30
BLUE_PURPLE_VALUE = (0.06, 0.90)
BLUE_PURPLE_FRAME_SHARE = 0.30


def blue_purple_share(video):
    frames = decode_rgb(video, PALETTE_FPS, PALETTE_WIDTH).astype(np.float32) / 255

    if not len(frames):
        return 0.0

    red, green, blue = frames[..., 0], frames[..., 1], frames[..., 2]
    brightest, darkest = frames.max(-1), frames.min(-1)
    spread = brightest - darkest + 1e-6
    saturation = spread / (brightest + 1e-6)
    hue = (
        np.where(
            brightest == red,
            ((green - blue) / spread) % 6,
            np.where(brightest == green, (blue - red) / spread + 2, (red - green) / spread + 4),
        )
        * 60
    )

    tinted = (
        (hue >= BLUE_PURPLE_HUE[0])
        & (hue <= BLUE_PURPLE_HUE[1])
        & (saturation >= BLUE_PURPLE_MIN_SATURATION)
        & (brightest >= BLUE_PURPLE_VALUE[0])
        & (brightest <= BLUE_PURPLE_VALUE[1])
    )
    washed_frames = tinted.reshape(len(frames), -1).mean(1) >= BLUE_PURPLE_FRAME_SHARE

    return round(float(washed_frames.mean()), 3)


def loudness(video):
    output = subprocess.run(
        ["ffmpeg", "-nostats", "-i", video, "-filter_complex", "ebur128=peak=true", "-f", "null", "-"],
        capture_output=True,
        text=True,
    ).stderr
    summary = output[output.rfind("Summary:") :]

    integrated = re.search(r"I:\s+(-?[\d.]+|-inf) LUFS", summary)
    peak = re.search(r"Peak:\s+(-?[\d.]+|-inf) dBFS", summary)

    def parse(match):
        return None if match is None or match.group(1) == "-inf" else float(match.group(1))

    return {"integratedLufs": parse(integrated), "truePeakDb": parse(peak)}


def measure(video, boundaries):
    frames = decode_gray(video)
    _, _, duration = probe(video)
    differences = pair_differences(frames) if len(frames) > 1 else np.zeros(0)
    cuts = cut_mask(differences)

    excluded = np.zeros(len(frames), bool)
    edge = int(round(EDGE_SECONDS * ANALYSIS_FPS))
    excluded[:edge] = True
    excluded[max(0, len(frames) - edge) :] = True

    window = int(round(BOUNDARY_SECONDS * ANALYSIS_FPS))
    for seconds in boundaries:
        center = int(round(seconds * ANALYSIS_FPS))
        excluded[max(0, center - window) : center + window + 1] = True

    for index in np.where(cuts)[0]:
        excluded[index : index + 2] = True

    in_shot = ~(excluded[1:] | excluded[:-1])[: len(differences)] & ~cuts
    moving = differences[in_shot]

    return {
        "durationSeconds": round(duration, 2),
        "fastRatio": round(float((moving >= FAST_DIFFERENCE).mean()), 3) if len(moving) else 0.0,
        "longestStillSeconds": round(longest_run_seconds((differences < STILL_DIFFERENCE) & in_shot), 2),
        "blankRuns": runs(blank_mask(frames) & ~excluded),
        "bluePurpleShare": blue_purple_share(video),
        "loudness": loudness(video),
    }


if __name__ == "__main__":
    video_path, boundaries_path, output_path = sys.argv[1:4]
    scene_boundaries = json.loads(open(boundaries_path).read())

    with open(output_path, "w") as output:
        json.dump(measure(video_path, scene_boundaries), output)
