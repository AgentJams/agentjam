"""Applies an art style to a NarratedScene.

The host writes each scene's style to styles/assigned/<SceneClass>.json before rendering it, as the
StylePack the agent chose: role colors, a font, a stroke width and a background texture. Every pack
is defined once, in src/style/constants.ts, so this module holds no style of its own.
"""

import json
from pathlib import Path
from types import SimpleNamespace

from manim import (
    Arc,
    Arrow,
    Circle,
    DashedLine,
    Dot,
    Line,
    MarkupText,
    MathTex,
    Polygon,
    Rectangle,
    RoundedRectangle,
    Square,
    Tex,
    Text,
    Triangle,
    config,
)
from manim.utils.color import ManimColor

from styles.textures import texture_path

ASSIGNED_DIR = Path("styles/assigned")
SHAPES = (Arc, Circle, Line, DashedLine, Arrow, Polygon, Rectangle, RoundedRectangle, Square, Triangle)


def assigned_style(scene_class):
    path = ASSIGNED_DIR / f"{scene_class}.json"

    return json.loads(path.read_text()) if path.exists() else None


def apply_style(scene, pack):
    """Configures the scene's background, text and shape defaults, returning its palette by role."""

    if pack is None:
        return None

    palette = SimpleNamespace(**{role: ManimColor(color) for role, color in pack["palette"].items()})
    camera = scene.renderer.camera

    camera.background_color = palette.background

    if pack["texture"] != "none":
        camera.background_image = texture_path(
            pack["texture"], pack["palette"]["background"], config.pixel_width, config.pixel_height
        )

    camera.init_background()
    camera.reset()

    text_defaults = {"color": palette.text, **({"font": pack["font"]} if pack["font"] else {})}

    for text_class in (Text, MarkupText):
        text_class.set_default(**text_defaults)

    for tex_class in (MathTex, Tex):
        tex_class.set_default(color=palette.text)

    for shape in SHAPES:
        shape.set_default(color=palette.primary, stroke_width=pack["strokeWidth"])

    Dot.set_default(color=palette.accent)

    return palette
