"""Paths, settings and small helpers shared by the studio scripts behind `vid`.

The workspace holds the project the editor writes (`project/`: tokens, storyboard, shots and the
finished video) and what the scripts derive from the footage (`edit/`: the normalized source, the
cut the edit is built on, word timings and mattes). Every time is in seconds of that cut, called
the base, unless a name says otherwise.
"""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

HOME = Path(os.environ.get("VID_HOME", "/home/user/video"))

# INVARIANT: these match STUDIO_DIR, HYPERFRAMES_ROOT and FFMPEG_SKILL_DIR in src/sandbox/constants.ts,
# where the template installs them.
STUDIO = Path(os.environ.get("VID_STUDIO", "/opt/studio"))
HYPERFRAMES_ROOT = Path(os.environ.get("HYPERFRAMES_ROOT", "/usr/local/lib/node_modules/hyperframes"))
FFMPEG_SKILL = Path(os.environ.get("VID_FFMPEG_SKILL", "/opt/ffmpeg-skill"))

PROJECT = HOME / "project"
SHOTS = PROJECT / "shots"
OUT = PROJECT / "out"
TOKENS = PROJECT / "tokens.css"
TIMELINE = PROJECT / "timeline.json"
SKILLS = HOME / "skills"

EDIT = HOME / "edit"
SOURCE = EDIT / "source.mp4"
ANALYSIS = EDIT / "analysis.json"
BASE = EDIT / "base.mp4"
BASE_INFO = EDIT / "base.json"
MATTES = EDIT / "matte"

FPS = 30
SAMPLE_RATE = 48_000
SHOT_ID = r"[a-z0-9][a-z0-9-]{0,39}"

# INVARIANT: a pack holds the analysis of its footage under this name, outside the project it unpacks into.
PACKED_ANALYSIS = "edit-analysis.json"

# INVARIANT: a pack leaves these out of a shot and `vid` writes them again, so a shot's signature never reads them.
DERIVED_SHOT_FILES = {"plate.mp4", "cutout.webm", "matte.mp4", "words.json", "faces.json", "subject.json", "check.json"}

# INVARIANT: matches HYPERFRAMES_ENV in src/sandbox/constants.ts, which the template build runs with.
HYPERFRAMES_ENV = {
    "HYPERFRAMES_TELEMETRY_DISABLED": "1",
    "DO_NOT_TRACK": "1",
    "HYPERFRAMES_SKIP_SKILLS": "1",
    "HYPERFRAMES_NO_UPDATE_CHECK": "1",
    "HYPERFRAMES_NO_AUTO_INSTALL": "1",
    "HYPERFRAMES_NO_OPTIONAL_INSTALL": "1",
    "NO_COLOR": "1",
}


class Problem(Exception):
    """Something the editor can fix, reported as one line instead of a traceback."""


def fail(message):
    raise Problem(message)


def read_json(path):
    return json.loads(Path(path).read_text())


def compact(value):
    return json.dumps(value, separators=(", ", ": "))


def write_json(path, value):
    """Writes JSON a person or a model can scan: a list's items, and an object's fields, one per line."""

    if isinstance(value, list):
        lines = ",\n".join(f" {compact(item)}" for item in value)
        text = f"[\n{lines}\n]\n" if value else "[]\n"
    else:
        lines = ",\n".join(f" {json.dumps(key)}: {compact(item)}" for key, item in value.items())
        text = f"{{\n{lines}\n}}\n"

    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(text)


def tail(text, limit=1500):
    text = text.strip()

    return text if len(text) <= limit else f"...{text[-limit:]}"


def run(command, cwd=None, env=None, timeout=None):
    """Runs a command, returning its output, and reports the end of its error output if it fails."""

    done = subprocess.run(
        [str(part) for part in command],
        cwd=cwd,
        env={**os.environ, **(env or {})},
        capture_output=True,
        text=True,
        timeout=timeout,
    )

    if done.returncode != 0:
        fail(f"{Path(str(command[0])).name} failed:\n{tail(done.stderr or done.stdout)}")

    return done.stdout


def ffmpeg(*arguments):
    return run(["ffmpeg", "-v", "error", "-y", *arguments])


def probe(path):
    """Reads a video's width, height, frame rate and length in seconds."""

    output = run(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height,r_frame_rate:format=duration", "-of", "json", path,
        ]
    )
    info = json.loads(output)
    stream = info["streams"][0]
    numerator, denominator = stream["r_frame_rate"].split("/")

    return {
        "width": int(stream["width"]),
        "height": int(stream["height"]),
        "fps": float(numerator) / float(denominator),
        "duration": float(info["format"]["duration"]),
    }


def has_audio(path):
    output = run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", path])

    return bool(output.strip())


def on_frame(seconds):
    return round(round(seconds * FPS) / FPS, 4)


def timestamp(seconds):
    """Writes seconds as an SRT timestamp, such as 00:01:02,500."""

    milliseconds = int(round(seconds * 1000))
    whole, fraction = divmod(milliseconds, 1000)

    return f"{whole // 3600:02d}:{whole % 3600 // 60:02d}:{whole % 60:02d},{fraction:03d}"


def base_info():
    if not BASE_INFO.exists():
        fail("There is no footage yet: run `vid ingest <file>` first")

    return read_json(BASE_INFO)


def require_footage(action):
    if base_info().get("canvas"):
        fail(f"The edit is on a blank canvas, with no footage or speaker to {action}. Build what the shot shows on its page")


def require_own_frames(shot, action):
    if shot.get("clip"):
        fail(f"Shot {shot['id']} is laid over clip {shot['clip']}, with no frames of its own to {action}. Do it in a shot of the whole video")


def shot_dir(shot_id):
    directory = SHOTS / shot_id

    if not (directory / "shot.json").exists():
        known = ", ".join(sorted(path.parent.name for path in SHOTS.glob("*/shot.json"))) or "none yet"
        fail(f"There is no shot named {shot_id}. Shots: {known}. Make one with `vid new {shot_id} --start S --end E`")

    return directory


def load_shot(shot_id):
    return read_json(shot_dir(shot_id) / "shot.json")


def all_shots():
    return sorted((read_json(path) for path in SHOTS.glob("*/shot.json")), key=lambda shot: (shot["start"], shot["id"]))


def chrome():
    found = sorted((Path.home() / ".cache/hyperframes/chrome").glob("chrome-headless-shell/*/*/chrome-headless-shell"))

    if not found:
        fail("Chrome isn't installed for HyperFrames: run `hyperframes browser ensure`")

    return found[-1]


def studio_fonts():
    """Lists the font families the studio's stylesheet declares, the only ones a shot can set type in."""

    return sorted(set(re.findall(r"font-family: '([^']+)'", (STUDIO / "web/fonts.css").read_text())))


def hyperframes(arguments, cwd, timeout=None):
    """Runs a HyperFrames command in a shot's folder, reporting only its own summary of a failure."""

    done = subprocess.run(
        ["hyperframes", *arguments],
        cwd=cwd,
        env={**os.environ, **HYPERFRAMES_ENV},
        capture_output=True,
        text=True,
        timeout=timeout,
    )

    if done.returncode != 0:
        output = done.stdout + done.stderr
        summary = output[output.rfind("\u2717") :] if "\u2717" in output else output

        fail(f"hyperframes {arguments[0]} failed:\n{tail(summary, 900)}")

    return done.stdout


def relative(path):
    path = Path(path)

    return str(path.relative_to(PROJECT)) if path.is_relative_to(PROJECT) else str(path)


def main(handler):
    """Runs a script's entry point, printing a `Problem` as one line and exiting with 1."""

    try:
        handler()
    except Problem as problem:
        print(f"error: {problem}", file=sys.stderr)
        sys.exit(1)
    except subprocess.TimeoutExpired as expired:
        print(f"error: {Path(str(expired.cmd[0])).name} timed out after {expired.timeout:.0f}s", file=sys.stderr)
        sys.exit(1)
