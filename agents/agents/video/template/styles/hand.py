"""Helpers that make Manim's exact geometry look drawn by hand, for the chalkboard and paper styles.

Every helper takes a seed and displaces points once, when it's called, so a drawing keeps the same
wobble in every frame instead of boiling.
"""

import numpy as np
from manim import Line, VGroup


def path_noise(count, amount, seed, octaves=3):
    rng = np.random.default_rng(seed)
    progress = np.linspace(0, 1, count)
    offsets = np.zeros((count, 2))

    for octave in range(octaves):
        knots = 3 * 2**octave
        values = rng.standard_normal((knots + 1, 2))
        offsets += np.stack(
            [np.interp(progress * knots, np.arange(knots + 1), values[:, axis]) for axis in (0, 1)], axis=1
        ) / 2**octave

    return offsets * amount


def wobble(mobject, amount=0.03, seed=0):
    """Displaces every point of a mobject along smooth noise, so its lines waver like a hand's."""

    for index, part in enumerate(mobject.family_members_with_points()):
        part.points[:, :2] += path_noise(len(part.points), amount, seed + index)

    return mobject


def sketch_line(start, end, overshoot=0.08, amount=0.02, seed=0, **kwargs):
    """Draws a line that runs slightly past both ends, as a quick pen stroke does."""

    start, end = np.array(start, float), np.array(end, float)
    direction = (end - start) / (np.linalg.norm(end - start) or 1)
    rng = np.random.default_rng(seed)
    extra = overshoot * (0.5 + rng.random(2))

    return wobble(Line(start - direction * extra[0], end + direction * extra[1], **kwargs), amount, seed)


def sketch_rect(width, height, overshoot=0.1, amount=0.02, seed=0, **kwargs):
    """Draws a rectangle as four strokes whose corners overshoot, centered on the origin."""

    corners = [
        np.array([-width / 2, -height / 2, 0]),
        np.array([width / 2, -height / 2, 0]),
        np.array([width / 2, height / 2, 0]),
        np.array([-width / 2, height / 2, 0]),
    ]

    return VGroup(
        *[
            sketch_line(corners[index], corners[(index + 1) % 4], overshoot, amount, seed + index, **kwargs)
            for index in range(4)
        ]
    )


def jitter_text(text, shift=0.015, angle=0.04, seed=0):
    """Nudges and tilts each glyph of a Text slightly, so it looks lettered by hand."""

    rng = np.random.default_rng(seed)

    for glyph in text.submobjects:
        glyph.shift(np.array([*rng.normal(0, shift, 2), 0]))
        glyph.rotate(rng.normal(0, angle))

    return text
