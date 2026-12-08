"""Finds where the speaker's face is in a video, for editing/analyze.py.

faces samples the video FACE_FPS times a second and returns the largest face in each sample as
[{"t", "x", "y", "w", "h"}], its box in fractions of the frame, smoothed over FACE_SMOOTH_SECONDS.
Samples without a face are left out.

The face model is baked into the template, since the sandbox is offline.
"""

import json
import statistics
import subprocess
from pathlib import Path

import mediapipe as mp
import numpy as np
from mediapipe.tasks.python import BaseOptions, vision

# INVARIANT: matches PERCEPTION_MODEL_DIR and FACE_MODEL_FILE in src/sandbox/constants.ts, which the
# template downloads the model into.
FACE_MODEL = Path("/opt/models/blaze_face_short_range.tflite")

FACE_FPS = 5
FACE_WIDTH = 640
FACE_SMOOTH_SECONDS = 0.6
MIN_FACE_SCORE = 0.5


def probe(path):
    output = subprocess.check_output(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height", "-of", "json", path,
        ]
    )
    stream = json.loads(output)["streams"][0]

    return int(stream["width"]), int(stream["height"])


def frames(path, width, height, filters):
    """Decodes a video to RGB frames of the given size, after the given ffmpeg filters."""
    decoder = subprocess.Popen(
        [
            "ffmpeg", "-v", "error", "-i", path,
            "-vf", f"{filters},scale={width}:{height},format=rgb24", "-f", "rawvideo", "-",
        ],
        stdout=subprocess.PIPE,
    )
    size = width * height * 3

    while chunk := decoder.stdout.read(size):
        if len(chunk) < size:
            break

        yield np.frombuffer(chunk, np.uint8).reshape(height, width, 3)

    decoder.wait()


def even(value):
    return max(2, int(round(value / 2)) * 2)


def largest_face(detector, frame):
    found = detector.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(frame)))
    boxes = [
        detection.bounding_box
        for detection in found.detections
        if detection.categories and detection.categories[0].score >= MIN_FACE_SCORE
    ]

    return max(boxes, key=lambda box: box.width * box.height, default=None)


def smooth(samples):
    def median_near(sample, key):
        return statistics.median(
            other[key] for other in samples if abs(other["t"] - sample["t"]) <= FACE_SMOOTH_SECONDS / 2
        )

    return [
        {"t": sample["t"], **{key: round(median_near(sample, key), 4) for key in ("x", "y", "w", "h")}}
        for sample in samples
    ]


def faces(path):
    width, height = probe(path)
    sample_width, sample_height = FACE_WIDTH, even(FACE_WIDTH * height / width)
    options = vision.FaceDetectorOptions(base_options=BaseOptions(model_asset_path=str(FACE_MODEL)))
    samples = []

    with vision.FaceDetector.create_from_options(options) as detector:
        for index, frame in enumerate(frames(path, sample_width, sample_height, f"fps={FACE_FPS}")):
            box = largest_face(detector, frame)

            if box is not None:
                samples.append(
                    {
                        "t": round(index / FACE_FPS, 3),
                        "x": box.origin_x / sample_width,
                        "y": box.origin_y / sample_height,
                        "w": box.width / sample_width,
                        "h": box.height / sample_height,
                    }
                )

    return smooth(samples)
