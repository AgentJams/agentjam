"""What the Python tests share: the path to the studio scripts under test, and footage described as `base.json` holds it."""

import pathlib
import sys

AGENT = pathlib.Path(__file__).resolve().parents[2]

sys.path.insert(0, str(AGENT / "template" / "studio"))

FPS = 30


def base(faces=(), width=1920, height=1080, duration=20.0):
    """The base as `vid ingest` describes it, with the speaker's face sampled where `faces` says."""

    return {"duration": duration, "width": width, "height": height, "fps": FPS, "keep": [[0, duration]], "words": [], "faces": list(faces)}


def face(t, center_x, center_y=0.4, size=0.2):
    """A face sample whose box is centred on a point, in fractions of the frame."""

    return {"t": t, "x": center_x - size / 2, "y": center_y - size / 2, "w": size, "h": size}
