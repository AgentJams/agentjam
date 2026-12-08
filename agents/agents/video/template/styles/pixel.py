"""Helpers for the pixel style, which snaps drawings to a coarse grid like a low-resolution screen."""

import numpy as np
from manim import Square, VGroup

CELL = 0.125


def snap_to_grid(mobject, cell=CELL):
    """Rounds every point of a mobject to the pixel grid, turning curves into stepped outlines."""

    for part in mobject.family_members_with_points():
        part.points[:, :2] = np.round(part.points[:, :2] / cell) * cell

    return mobject


def pixel_block(columns, rows, cell=CELL, **kwargs):
    """Builds a filled rectangle of square pixels, centered on the origin."""

    return VGroup(
        *[
            Square(side_length=cell, stroke_width=0, fill_opacity=1, **kwargs).move_to(
                [(column - (columns - 1) / 2) * cell, (row - (rows - 1) / 2) * cell, 0]
            )
            for column in range(columns)
            for row in range(rows)
        ]
    )
