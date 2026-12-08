import json
import random
import re
from contextlib import contextmanager
from pathlib import Path

import numpy as np
from manim import DL, UR, DecimalNumber, MarkupText, Scene, SingleStringMathTex, Text, config

from styles import apply_style, assigned_style

NARRATION_DIR = Path("narration")
TIMELINES_DIR = Path("timelines")
AUDITS_DIR = Path("audits")

SEED = 0
AUDIT_INTERVAL_SECONDS = 0.25
MIN_VISIBLE_OPACITY = 0.35
TEXT_TYPES = (Text, MarkupText, SingleStringMathTex, DecimalNumber)


def normalize_word(word):
    return re.sub(r"[^a-z0-9]", "", word.lower())


class NarratedScene(Scene):
    """A Manim scene whose beats each play one narration clip.

    Each beat starts its clip when it begins, and lasts at least as long as the clip, so the
    narration can't drift from the animations however long they run. Once the scene finishes, it
    writes the beats it played to timelines/<SceneClass>.json, and where its text sat on screen,
    sampled every AUDIT_INTERVAL_SECONDS, to audits/<SceneClass>.json. The scene's assigned style
    sets its background and defaults, and `self.palette` holds the style's colors by role.
    """

    def setup(self):
        random.seed(SEED)
        np.random.seed(SEED)

        self.palette = apply_style(self, assigned_style(type(self).__name__))

        self.clips = json.loads((NARRATION_DIR / "manifest.json").read_text())
        words_file = NARRATION_DIR / "words.json"
        self.words = json.loads(words_file.read_text()) if words_file.exists() else {}

        self.timeline = []
        self.layout_samples = []
        self.current_beat = None

    @contextmanager
    def beat(self, beat_id):
        """Plays the narration clip of `beat_id`, yielding its duration in seconds."""

        clip = self.clips[beat_id]
        start = self.renderer.time

        self.current_beat = (beat_id, start)
        self.add_sound(str(NARRATION_DIR / clip["file"]))
        yield clip["durationSeconds"]

        remaining = clip["durationSeconds"] - (self.renderer.time - start)

        # WARNING: Manim rounds a wait down to whole frames, so waiting one frame longer keeps the
        # clip from spilling into the next beat.
        if remaining > 0:
            self.wait(remaining + 1 / config.frame_rate)

        self.current_beat = None
        self.timeline.append(
            {"beatId": beat_id, "startSeconds": start, "endSeconds": self.renderer.time}
        )

    def until_word(self, word, lead=0, occurrence=1):
        """Waits until `lead` seconds before the current beat's narration speaks `word`."""

        if self.current_beat is None:
            raise RuntimeError("until_word must be called inside a beat")

        beat_id, start = self.current_beat
        heard = self.words.get(beat_id, [])
        matches = [spoken for spoken in heard if normalize_word(spoken["word"]) == normalize_word(word)]

        if len(matches) < occurrence:
            spoken_words = " ".join(spoken["word"] for spoken in heard)
            raise ValueError(
                f'Beat {beat_id} says "{word}" fewer than {occurrence} times. '
                f"Its narration was heard as: {spoken_words}"
            )

        wait = start + matches[occurrence - 1]["start"] - lead - self.renderer.time

        if wait > 0:
            self.wait(wait)

    def play(self, *args, **kwargs):
        self.record_layout(force=True)
        super().play(*args, **kwargs)
        self.record_layout(force=True)

    def update_to_time(self, t):
        super().update_to_time(t)
        self.record_layout()

    def record_layout(self, force=False):
        now = round(self.renderer.time, 3)
        last = self.layout_samples[-1]["seconds"] if self.layout_samples else None

        if last is not None and (now == last or (not force and now - last < AUDIT_INTERVAL_SECONDS)):
            return

        self.layout_samples.append({"seconds": now, "items": self.text_boxes()})

    def text_boxes(self):
        boxes = []

        def visit(mobject):
            if isinstance(mobject, TEXT_TYPES):
                if is_visible(mobject):
                    boxes.append(describe_text(mobject))
                return

            for submobject in mobject.submobjects:
                visit(submobject)

        for mobject in self.mobjects:
            visit(mobject)

        return boxes

    def tear_down(self):
        TIMELINES_DIR.mkdir(exist_ok=True)
        (TIMELINES_DIR / f"{type(self).__name__}.json").write_text(json.dumps(self.timeline))

        AUDITS_DIR.mkdir(exist_ok=True)
        (AUDITS_DIR / f"{type(self).__name__}.json").write_text(
            json.dumps(
                {
                    "frameWidth": config.frame_width,
                    "frameHeight": config.frame_height,
                    "samples": self.layout_samples,
                }
            )
        )


def is_visible(mobject):
    return any(
        part.get_fill_opacity() > MIN_VISIBLE_OPACITY or part.get_stroke_opacity() > MIN_VISIBLE_OPACITY
        for part in mobject.family_members_with_points()
    )


def describe_text(mobject):
    left, bottom = mobject.get_corner(DL)[:2]
    right, top = mobject.get_corner(UR)[:2]

    if isinstance(mobject, DecimalNumber):
        text = str(mobject.get_value())
    else:
        # WARNING: Text.text drops the string's spaces, so original_text is read first.
        text = (
            getattr(mobject, "original_text", None)
            or getattr(mobject, "text", None)
            or getattr(mobject, "tex_string", "")
        )

    try:
        font_size = round(float(mobject.font_size), 1)
    except (AttributeError, TypeError, ZeroDivisionError):
        font_size = None

    return {
        "text": text,
        "box": [round(float(value), 3) for value in (left, bottom, right, top)],
        "fontSize": font_size,
    }
