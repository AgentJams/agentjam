"""Tiles labeled frames of a video into one JPEG, so a model can review many moments in one image.

Usage: python quality/contact_sheet.py <video> <frames json> <output jpg>

The frames JSON lists {"seconds": number, "label": string} in the order to tile them.
"""

import json
import sys

import cv2
import numpy as np
from frames import frame_at

CELL_WIDTH = 480
COLUMNS = 4
PADDING = 6
LABEL_HEIGHT = 28
BACKGROUND = (40, 40, 40)
LABEL_COLOR = (255, 255, 255)
JPEG_QUALITY = 85


def cell(video, seconds, label):
    frame = frame_at(video, seconds)

    if frame is None:
        frame = np.zeros((270, 480, 3), np.uint8)

    height = int(round(frame.shape[0] * CELL_WIDTH / frame.shape[1]))
    image = cv2.resize(cv2.cvtColor(frame, cv2.COLOR_RGB2BGR), (CELL_WIDTH, height), interpolation=cv2.INTER_AREA)

    banner = np.full((LABEL_HEIGHT, CELL_WIDTH, 3), BACKGROUND, np.uint8)
    cv2.putText(banner, label, (8, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.6, LABEL_COLOR, 1, cv2.LINE_AA)

    return np.vstack([banner, image])


def contact_sheet(video, frames):
    cells = [cell(video, frame["seconds"], frame["label"]) for frame in frames]
    cell_height = max(image.shape[0] for image in cells)
    rows = -(-len(cells) // COLUMNS)
    columns = min(COLUMNS, len(cells))

    sheet = np.full(
        (rows * (cell_height + PADDING) + PADDING, columns * (CELL_WIDTH + PADDING) + PADDING, 3),
        BACKGROUND,
        np.uint8,
    )

    for index, image in enumerate(cells):
        row, column = divmod(index, COLUMNS)
        y = PADDING + row * (cell_height + PADDING)
        x = PADDING + column * (CELL_WIDTH + PADDING)
        sheet[y : y + image.shape[0], x : x + CELL_WIDTH] = image

    return sheet


if __name__ == "__main__":
    video_path, frames_path, output_path = sys.argv[1:4]
    requested = json.loads(open(frames_path).read())

    cv2.imwrite(output_path, contact_sheet(video_path, requested), [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY])
