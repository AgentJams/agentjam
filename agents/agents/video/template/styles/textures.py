"""Generates the background textures and the film grain of the textured styles.

Every texture is generated from a fixed seed, once per resolution and background color, so it never
changes between frames, scenes or renders. Textures are cached under styles/textures/.

Usage: python styles/textures.py grain <width> <height>
"""

import os
import sys
from pathlib import Path

import cv2
import numpy as np

TEXTURES_DIR = Path("styles/textures")
SEED = 7
FRAME_WIDTH_UNITS = 14.222


def fbm(width, height, seed, octaves=5, base_cells=4):
    rng = np.random.default_rng(seed)
    noise = np.zeros((height, width), np.float32)

    for octave in range(octaves):
        cells = base_cells * 2**octave
        grid = rng.standard_normal((cells, max(1, cells * width // height))).astype(np.float32)
        noise += cv2.resize(grid, (width, height), interpolation=cv2.INTER_CUBIC) / 2**octave

    return noise / np.abs(noise).max()


def hex_to_bgr(color):
    color = color.lstrip("#")

    return np.array([int(color[index : index + 2], 16) for index in (4, 2, 0)], np.float32)


def paper(width, height, background):
    fibers = fbm(width, height, SEED, octaves=7, base_cells=24)
    mottling = fbm(width, height, SEED + 1)
    shade = 1 + 0.035 * mottling + 0.02 * fibers

    return hex_to_bgr(background) * shade[..., None]


def chalk(width, height, background):
    smudges = fbm(width, height, SEED + 2, octaves=4, base_cells=3)
    dust = fbm(width, height, SEED + 3, octaves=6, base_cells=32)
    shade = 1 + 0.08 * smudges + 0.03 * dust

    return hex_to_bgr(background) * shade[..., None] + 6 * np.clip(smudges, 0, 1)[..., None]


def grid(width, height, background):
    image = np.tile(hex_to_bgr(background), (height, width, 1))
    unit = width / FRAME_WIDTH_UNITS
    lines = np.zeros((height, width), np.float32)

    for spacing, strength in ((unit / 2, 0.07), (unit * 2, 0.16)):
        columns = (np.arange(width) - width / 2) % spacing < 1.2
        rows = (np.arange(height) - height / 2) % spacing < 1.2
        lines = np.maximum(lines, strength * (rows[:, None] | columns[None, :]))

    return image + (255 - image) * lines[..., None]


def grain(width, height, _background=None):
    rng = np.random.default_rng(SEED + 4)
    noise = rng.normal(128, 22, (height, width)).astype(np.float32)

    return np.repeat(cv2.GaussianBlur(noise, (0, 0), 0.6)[..., None], 3, axis=2)


GENERATORS = {"paper": paper, "chalk": chalk, "grid": grid, "grain": grain}


def texture_path(kind, background, width, height):
    """Returns the path of a texture, generating it the first time it's needed."""

    name = f"{kind}_{background.lstrip('#') if background else 'none'}_{width}x{height}.png"
    path = TEXTURES_DIR / name

    if not path.exists():
        TEXTURES_DIR.mkdir(parents=True, exist_ok=True)
        image = np.clip(GENERATORS[kind](width, height, background), 0, 255).astype(np.uint8)
        partial = path.with_suffix(f".{os.getpid()}.png")
        cv2.imwrite(str(partial), image)
        # WARNING: scenes render in parallel, so the texture is written under a temporary name and
        # renamed into place, letting no render read a half-written file.
        os.replace(partial, path)

    return str(path)


if __name__ == "__main__":
    texture_kind, frame_width, frame_height = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
    print(texture_path(texture_kind, None, frame_width, frame_height))
