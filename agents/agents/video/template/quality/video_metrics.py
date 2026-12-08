"""Measures a rendered scene for the animation loop: blank stretches, stillness, sudden jumps, and
how well its text stands out from what's behind it.

Usage: python quality/video_metrics.py <video> <audit json> <output json>
"""

import json
import sys

import numpy as np
from frames import (
    ANALYSIS_FPS,
    STILL_DIFFERENCE,
    blank_mask,
    cut_mask,
    decode_gray,
    frame_at,
    longest_run_seconds,
    pair_differences,
    probe,
    runs,
)

EDGE_SECONDS = 0.5
CONTRAST_INTERVAL_SECONDS = 1.0
CONTRAST_RING_PIXELS = 4
MIN_TEXT_CHARS = 2


def relative_luminance(rgb):
    channels = rgb.astype(np.float32) / 255
    linear = np.where(channels <= 0.04045, channels / 12.92, ((channels + 0.055) / 1.055) ** 2.4)
    return linear @ np.array([0.2126, 0.7152, 0.0722], np.float32)


def text_contrast(frame, box, frame_width, frame_height):
    """The contrast ratio between a text box's strongest strokes and the background around it."""

    height, width = frame.shape[:2]
    left, bottom, right, top = box

    x0 = int((left / frame_width + 0.5) * width)
    x1 = int((right / frame_width + 0.5) * width)
    y0 = int((0.5 - top / frame_height) * height)
    y1 = int((0.5 - bottom / frame_height) * height)

    x0, x1 = max(0, x0), min(width, x1)
    y0, y1 = max(0, y0), min(height, y1)

    if x1 - x0 < 2 or y1 - y0 < 2:
        return None

    ring = CONTRAST_RING_PIXELS
    outer = frame[max(0, y0 - ring) : min(height, y1 + ring), max(0, x0 - ring) : min(width, x1 + ring)]
    mask = np.ones(outer.shape[:2], bool)
    mask[min(ring, y0) : min(ring, y0) + (y1 - y0), min(ring, x0) : min(ring, x0) + (x1 - x0)] = False

    if not mask.any():
        return None

    background = float(np.median(relative_luminance(outer[mask])))
    inside = relative_luminance(frame[y0:y1, x0:x1]).ravel()
    distance = np.abs(inside - background)
    strokes = float(inside[distance >= np.percentile(distance, 95)].mean())

    lighter, darker = max(background, strokes), min(background, strokes)

    return round((lighter + 0.05) / (darker + 0.05), 2)


def contrast_samples(video, audit):
    samples, last = [], None

    for sample in audit["samples"]:
        if last is not None and sample["seconds"] - last < CONTRAST_INTERVAL_SECONDS:
            continue

        items = [item for item in sample["items"] if len(item["text"].strip()) >= MIN_TEXT_CHARS]

        if not items:
            continue

        frame = frame_at(video, sample["seconds"])

        if frame is None:
            continue

        last = sample["seconds"]

        for item in items:
            ratio = text_contrast(frame, item["box"], audit["frameWidth"], audit["frameHeight"])

            if ratio is not None:
                samples.append({"text": item["text"], "seconds": sample["seconds"], "contrast": ratio})

    return samples


def measure(video, audit):
    frames = decode_gray(video)
    _, _, duration = probe(video)
    differences = pair_differences(frames) if len(frames) > 1 else np.zeros(0)
    cuts = cut_mask(differences)

    edge = int(round(EDGE_SECONDS * ANALYSIS_FPS))
    interior = np.zeros(len(frames), bool)
    interior[edge : max(edge, len(frames) - edge)] = True

    still = (differences < STILL_DIFFERENCE) & ~cuts

    return {
        "durationSeconds": round(duration, 2),
        "blankRuns": runs(blank_mask(frames) & interior),
        "longestStillSeconds": round(longest_run_seconds(still), 2),
        "stillShare": round(float(still.mean()), 3) if len(still) else 0.0,
        "jumpSeconds": [round((index + 1) / ANALYSIS_FPS, 2) for index in np.where(cuts)[0]],
        "contrast": contrast_samples(video, audit),
    }


if __name__ == "__main__":
    video_path, audit_path, output_path = sys.argv[1:4]
    audit_data = json.loads(open(audit_path).read())

    with open(output_path, "w") as output:
        json.dump(measure(video_path, audit_data), output)
