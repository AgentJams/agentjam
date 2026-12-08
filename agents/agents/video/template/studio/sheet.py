"""Tiles labeled frames into one JPEG, so a model can look at many moments of a shot or video at once.

A sheet of one frame is wide enough to judge detail; more frames trade size for coverage, so ask
for few frames to check an edge or a font, and many to check timing.
"""

import subprocess

import cv2
import numpy as np

from common import fail, probe

LAYOUTS = [(1, 1, 1280), (2, 2, 800), (4, 2, 800), (6, 3, 640), (9, 3, 640), (12, 4, 480), (16, 4, 480)]
MAX_FRAMES = LAYOUTS[-1][0]
PADDING = 6
LABEL_HEIGHT = 30
BACKGROUND = (32, 32, 32)
LABEL_COLOR = (255, 255, 255)
JPEG_QUALITY = 88


def layout(count):
    if count > MAX_FRAMES:
        fail(f"A sheet holds at most {MAX_FRAMES} frames; ask for fewer")

    return next((columns, width) for most, columns, width in LAYOUTS if count <= most)


def cell(image, label, width):
    height = int(round(image.shape[0] * width / image.shape[1]))
    scaled = cv2.resize(image, (width, height), interpolation=cv2.INTER_AREA)
    banner = np.full((LABEL_HEIGHT, width, 3), BACKGROUND, np.uint8)

    cv2.putText(banner, label, (8, 21), cv2.FONT_HERSHEY_SIMPLEX, 0.62, LABEL_COLOR, 1, cv2.LINE_AA)

    return np.vstack([banner, scaled])


def tile(images, labels, output):
    """Writes a sheet of BGR images, each under its label, in reading order."""

    columns, width = layout(len(images))
    cells = [cell(image, label, width) for image, label in zip(images, labels)]
    cell_height = max(image.shape[0] for image in cells)
    rows = -(-len(cells) // columns)
    columns = min(columns, len(cells))
    sheet = np.full(
        (rows * (cell_height + PADDING) + PADDING, columns * (width + PADDING) + PADDING, 3), BACKGROUND, np.uint8
    )

    for index, image in enumerate(cells):
        row, column = divmod(index, columns)
        top = PADDING + row * (cell_height + PADDING)
        left = PADDING + column * (width + PADDING)

        sheet[top : top + image.shape[0], left : left + width] = image

    output.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(output), sheet, [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY])


def video_frame(path, seconds, size):
    width, height = size
    raw = subprocess.run(
        [
            "ffmpeg", "-v", "error", "-ss", f"{seconds:.3f}", "-i", str(path),
            "-frames:v", "1", "-pix_fmt", "bgr24", "-f", "rawvideo", "-",
        ],
        capture_output=True,
    ).stdout

    if len(raw) < width * height * 3:
        return np.zeros((height, width, 3), np.uint8)

    return np.frombuffer(raw[: width * height * 3], np.uint8).reshape(height, width, 3)


def spread(start, end, count):
    step = (end - start) / count

    return [round(start + step * (index + 0.5), 2) for index in range(count)]


def strip(video, times, output, label=lambda seconds: f"{seconds:.2f}s"):
    """Writes a sheet of a video's frames at the given times, labeled with them."""

    info = probe(video)
    size = (info["width"], info["height"])

    tile([video_frame(video, seconds, size) for seconds in times], [label(seconds) for seconds in times], output)
