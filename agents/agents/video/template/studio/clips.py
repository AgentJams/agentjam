"""Cuts clips from the finished video: spans of it, each in its own shape, with its own shots, sound and captions.

project/clips.json is optional, and without it the edit is one video. With it, it lists the clips delivered
instead: [{"name": "teaser", "start": 4.2, "end": 31, "aspect": "9:16", "focus": "face"}], with times in
seconds of the base, which the finished video shares, and clips free to overlap. `aspect` is the clip's
shape, the video's own when left out, and a clip of another shape is cropped from the video at full
resolution. `focus` places the crop: "face", the default, follows the speaker's face steadily, and a number
from 0 to 1 fixes it, from the left or top edge at 0 to the right or bottom at 1. A clip with no face near
it is cropped from the middle.

`vid assemble` cuts each clip from the joined video with the overlay shots made for it alone (`vid new
--clip`) on top, and `assemble` masters its sound into out/clips/<name>.mp4 and re-times out/captions.srt
into out/clips/<name>.srt.
"""

import bisect
import json
import math
import re

from common import FPS, OUT, PROJECT, SHOT_ID, SHOTS, fail, ffmpeg, on_frame, timestamp

CLIPS_FILE = PROJECT / "clips.json"
CLIPS_DIR = OUT / "clips"
CAPTIONS = OUT / "captions.srt"
CLIP_KEYS = ("name", "start", "end", "aspect", "focus")
MAX_CLIPS = 6
MIN_CLIP_SECONDS = 1.0
MAX_ASPECT = 4
ASPECT = re.compile(r"([1-9][0-9]?):([1-9][0-9]?)")
CUE_TIMES = re.compile(r"(\d+):(\d+):(\d+),(\d+) --> (\d+):(\d+):(\d+),(\d+)")
FACE_REACH_SECONDS = 1.0
SMOOTHING_SECONDS = 0.5
DEAD_ZONE = 0.06
PATH_TOLERANCE_PX = 1


def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def parse(raw, info):
    """Checks clips.json's clips against the base, and puts each on frames with the size it is cut at."""

    if not isinstance(raw, list) or not all(isinstance(entry, dict) for entry in raw):
        fail('clips.json holds a list of clips, such as [{"name": "teaser", "start": 4.2, "end": 31, "aspect": "9:16"}]')

    if len(raw) > MAX_CLIPS:
        fail(f"clips.json holds at most {MAX_CLIPS} clips, and it lists {len(raw)}")

    names = [entry.get("name") for entry in raw]

    for name in names:
        if not isinstance(name, str) or not re.fullmatch(SHOT_ID, name):
            fail("Name each clip in lowercase letters, digits and dashes, such as teaser")

        if names.count(name) > 1:
            fail(f"clips.json names {name} twice: give each clip its own name")

    return [parse_clip(entry, info) for entry in raw]


def parse_clip(entry, info):
    name = entry["name"]
    unknown = sorted(set(entry) - set(CLIP_KEYS))
    aspect, focus = entry.get("aspect"), entry.get("focus", "face")

    if unknown:
        fail(f"Clip {name} doesn't take {', '.join(unknown)}: a clip has only {', '.join(CLIP_KEYS)}")

    if not is_number(entry.get("start")) or not is_number(entry.get("end")):
        fail(f"Give clip {name} a start and end in seconds of the base")

    if entry["start"] >= entry["end"]:
        fail(f"Clip {name} must start before its end")

    start, end = on_frame(entry["start"]), on_frame(min(entry["end"], info["duration"]))

    if start < 0 or start >= info["duration"]:
        fail(f"Clip {name} must start inside the base, which runs 0-{info['duration']:.2f}s")

    if end - start < MIN_CLIP_SECONDS:
        fail(f"Clip {name} must run at least {MIN_CLIP_SECONDS:g}s")

    shape = ASPECT.fullmatch(aspect) if isinstance(aspect, str) else None

    if aspect is not None and shape is None:
        fail(f"Give clip {name} an aspect such as 9:16, 1:1 or 16:9")

    if shape and not 1 / MAX_ASPECT <= int(shape[1]) / int(shape[2]) <= MAX_ASPECT:
        fail(f"Clip {name}'s aspect must be between 1:{MAX_ASPECT} and {MAX_ASPECT}:1")

    if focus != "face" and not (is_number(focus) and 0 <= focus <= 1):
        fail(f'Clip {name}\'s focus is "face" or a number from 0 to 1, where 0 keeps the left or top edge')

    width, height = crop_size(info["width"], info["height"], aspect)

    return {"name": name, "start": start, "end": end, "aspect": aspect, "focus": focus, "width": width, "height": height}


def load(info):
    """Reads the clips clips.json lists, or none when there is no clips.json."""

    if not CLIPS_FILE.exists():
        return []

    try:
        raw = json.loads(CLIPS_FILE.read_text())
    except json.JSONDecodeError as error:
        fail(f"clips.json isn't JSON: {error}")

    return parse(raw, info)


def find(name, info):
    if not CLIPS_FILE.exists():
        fail(f"There is no clips.json, so no clip {name} to make a shot for. List the clips in it first")

    plan = load(info)

    for clip in plan:
        if clip["name"] == name:
            return clip

    fail(f"There is no clip named {name} in clips.json. Clips: {', '.join(clip['name'] for clip in plan) or 'none'}")


def identity(plan):
    """What the clips are as clips.json sets them, which the record of an assembly hashes with the cut."""

    return [{key: clip[key] for key in CLIP_KEYS} for clip in plan]


def crop_size(width, height, aspect):
    """Returns the largest crop of a frame in a shape, in even pixels and never larger than the frame."""

    if aspect is None:
        return width, height

    across, down = (int(part) for part in aspect.split(":"))

    if width * down > height * across:
        return min(width, 2 * round(height * across / down / 2)), height

    return width, min(height, 2 * round(width * down / across / 2))


def frame_count(clip):
    return int(round((clip["end"] - clip["start"]) * FPS))


def frame_of(seconds, clip, positions):
    return min(max(int(round((seconds - clip["start"]) * FPS)), 0), len(positions) - 1)


def interpolate(times, values, seconds):
    index = bisect.bisect_right(times, seconds)

    if index == 0:
        return values[0]

    if index == len(times):
        return values[-1]

    before, after = times[index - 1], times[index]

    return values[index - 1] + (values[index] - values[index - 1]) * (seconds - before) / (after - before)


def face_centres(faces, clip, across):
    """Returns the face's centre on each of a clip's frames as a fraction of the frame, or None when no face is near it."""

    near = sorted(
        (face for face in faces if clip["start"] - FACE_REACH_SECONDS <= face["t"] <= clip["end"] + FACE_REACH_SECONDS),
        key=lambda face: face["t"],
    )

    if not near:
        return None

    times = [face["t"] for face in near]
    centres = [face["x"] + face["w"] / 2 if across else face["y"] + face["h"] / 2 for face in near]

    return [interpolate(times, centres, clip["start"] + frame / FPS) for frame in range(frame_count(clip))]


def smooth(values):
    """Blurs a path with a Gaussian of SMOOTHING_SECONDS, holding its first and last values past its ends."""

    sigma = SMOOTHING_SECONDS * FPS
    offsets = range(-math.ceil(3 * sigma), math.ceil(3 * sigma) + 1)
    weights = [math.exp(-((offset / sigma) ** 2) / 2) for offset in offsets]
    total = sum(weights)
    last = len(values) - 1

    return [
        sum(weight * values[min(max(index + offset, 0), last)] for offset, weight in zip(offsets, weights)) / total
        for index in range(len(values))
    ]


def hold(values, slack):
    """Keeps a path where it is until a value strays further than `slack` from it, then drags it along at that distance."""

    position = values[0]
    held = []

    for value in values:
        position = min(max(position, value - slack), value + slack)
        held.append(position)

    return held


def crop_path(clip, info):
    """Returns where the crop's top-left corner sits on each of a clip's frames, and whether it follows the face.

    The crop moves along the one axis it has room on. It follows the face's centre smoothed, holds still
    while the face stays within DEAD_ZONE of the crop's extent, and is smoothed again, so it glides rather
    than jitters.
    """

    width, height = info["width"], info["height"]
    across = clip["width"] < width
    room = width - clip["width"] if across else height - clip["height"]
    centres = face_centres(info["faces"], clip, across) if clip["focus"] == "face" and room > 0 else None

    if centres is None:
        share = 0.5 if clip["focus"] == "face" else clip["focus"]
        offsets = [round(share * room)] * frame_count(clip)
    else:
        extent = clip["width"] if across else clip["height"]
        wanted = [min(max(centre * (width if across else height) - extent / 2, 0), room) for centre in centres]
        offsets = [round(min(max(offset, 0), room)) for offset in smooth(hold(smooth(wanted), DEAD_ZONE * extent))]

    return [(offset, 0) if across else (0, offset) for offset in offsets], centres is not None


def keyframes(values, tolerance):
    """Returns the frames a path can be drawn through in straight lines that stray no further than `tolerance` from it."""

    kept = {0, len(values) - 1}
    spans = [(0, len(values) - 1)]

    while spans:
        first, last = spans.pop()
        worst, distance = None, tolerance

        for index in range(first + 1, last):
            line = values[first] + (values[last] - values[first]) * (index - first) / (last - first)

            if abs(values[index] - line) > distance:
                worst, distance = index, abs(values[index] - line)

        if worst is not None:
            kept.add(worst)
            spans += [(first, worst), (worst, last)]

    return sorted(kept)


def expression(values):
    """Writes a path as an ffmpeg expression of the frame number n, in straight lines between its keyframes."""

    if len(set(values)) == 1:
        return str(values[0])

    frames = keyframes(values, PATH_TOLERANCE_PX)
    lines = [
        f"gte(n,{first})*lt(n,{last})*({values[first]}{values[last] - values[first]:+d}*(n-{first})/{last - first})"
        for first, last in zip(frames, frames[1:])
    ]

    # WARNING: a sum of terms rather than nested if()s, since ffmpeg refuses an expression nested too deeply.
    return "+".join([*lines, f"gte(n,{frames[-1]})*{values[frames[-1]]}"])


def crop_filter(clip, positions):
    """Writes a crop at the clip's size whose corner follows a path, as an ffmpeg filter."""

    across = expression([x for x, _ in positions])
    down = expression([y for _, y in positions])

    return f"crop=w={clip['width']}:h={clip['height']}:x='{across}':y='{down}'"


def shot_crop(shot, clip, info):
    """Writes the crop of a clip shot's frames: its clip's path over the shot's span."""

    positions, _ = crop_path(clip, info)
    first = frame_of(shot["start"], clip, positions)

    return crop_filter(clip, [positions[min(first + frame, len(positions) - 1)] for frame in range(shot["frames"])])


def shot_faces(shot, clip, info):
    """Returns the face over a clip shot's span, in seconds of the shot and in pixels of its clip's crop."""

    positions, _ = crop_path(clip, info)
    width, height = info["width"], info["height"]
    faces = []

    for face in info["faces"]:
        if shot["start"] <= face["t"] < shot["end"]:
            x, y = positions[frame_of(face["t"], clip, positions)]
            faces.append(
                {
                    "t": round(face["t"] - shot["start"], 3),
                    "x": round(face["x"] * width - x),
                    "y": round(face["y"] * height - y),
                    "w": round(face["w"] * width),
                    "h": round(face["h"] * height),
                }
            )

    return faces


def place_shots(shots, plan, skip_unrendered):
    """Splits the shots into the finished video's own and each clip's, refusing or leaving out a clip shot its clip can't hold."""

    clips = {clip["name"]: clip for clip in plan}
    placed = {name: [] for name in clips}
    master, astray = [], []

    for shot in shots:
        clip = clips.get(shot.get("clip"))

        if not shot.get("clip"):
            master.append(shot)
        elif clip is None:
            astray.append(f"{shot['id']} (clips.json has no clip {shot['clip']})")
        elif not clip["start"] <= shot["start"] < shot["end"] <= clip["end"]:
            astray.append(f"{shot['id']} (outside {clip['name']}, {clip['start']:.2f}-{clip['end']:.2f}s)")
        elif (shot["width"], shot["height"]) != (clip["width"], clip["height"]):
            astray.append(f"{shot['id']} (made at {shot['width']}x{shot['height']}, but {clip['name']} is {clip['width']}x{clip['height']})")
        else:
            placed[clip["name"]].append(shot)

    listed = ", ".join(astray)

    if astray and not skip_unrendered:
        fail(
            f"These clip shots don't fit their clip: {listed}. Move each into its clip with "
            "`vid new <id> --clip <name> --start S --end E --keep-page`, or remove its folder"
        )

    if astray:
        print(f"Left out, for not fitting their clip: {listed}")

    return master, placed


def video_file(clip):
    return CLIPS_DIR / f"{clip['name']}.mp4"


def cut(clip, joined, shots, info, encode):
    """Cuts a clip from the joined video, cropped along its path with its own shots on top, before its sound is mastered.

    Returns the cut and whether its crop follows the face.
    """

    positions, tracked = crop_path(clip, info)
    frames = frame_count(clip)
    output = CLIPS_DIR / f"{clip['name']}.joined.mp4"
    inputs = ["-ss", f"{max(0.0, clip['start'] - 0.25 / FPS):.5f}", "-i", joined]
    steps = [f"[0:v]{crop_filter(clip, positions)},setsar=1[framed]"]
    current = "framed"

    for shot in shots:
        inputs += ["-c:v", "libvpx-vp9", "-i", SHOTS / shot["id"] / "render.webm"]
        index = inputs.count("-i") - 1
        steps += [
            f"[{index}:v]fps={FPS},setpts=PTS-STARTPTS+{shot['start'] - clip['start']:.4f}/TB[layer{index}]",
            f"[{current}][layer{index}]overlay=format=auto:eof_action=pass[over{index}]",
        ]
        current = f"over{index}"

    CLIPS_DIR.mkdir(parents=True, exist_ok=True)
    ffmpeg(
        *inputs, "-filter_complex", ";".join(steps), "-map", f"[{current}]", "-map", "0:a",
        "-frames:v", str(frames), "-t", f"{frames / FPS:.4f}", "-c:v", "libx264", *encode, "-pix_fmt", "yuv420p",
        "-r", str(FPS), "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", output,
    )

    return output, tracked


def fit(clip, mastered):
    """Writes out/clips/<name>.mp4 from a mastered cut, trimming the sound mastering pads a short clip with past its frames."""

    ffmpeg("-i", mastered, "-t", f"{frame_count(clip) / FPS:.4f}", "-c", "copy", "-movflags", "+faststart", video_file(clip))
    mastered.unlink()


def seconds_of(hours, minutes, seconds, milliseconds):
    return int(hours) * 3600 + int(minutes) * 60 + int(seconds) + int(milliseconds) / 1000


def retime_captions(text, start, end):
    """Keeps the SRT cues that fall in a span, cut to it and timed from its start."""

    blocks = []

    for block in re.split(r"\n\s*\n", text.strip()):
        lines = block.splitlines()
        times = CUE_TIMES.fullmatch(lines[1].strip()) if len(lines) > 2 else None

        if times is None:
            continue

        first, last = seconds_of(*times.groups()[:4]), seconds_of(*times.groups()[4:])

        if first < end and last > start:
            span = f"{timestamp(max(first, start) - start)} --> {timestamp(min(last, end) - start)}"
            blocks.append(f"{len(blocks) + 1}\n{span}\n" + "\n".join(lines[2:]) + "\n")

    return "\n".join(blocks)


def write_captions(clip):
    """Writes out/clips/<name>.srt from the captions over the clip's span, when there are any to time."""

    captions = retime_captions(CAPTIONS.read_text(), clip["start"], clip["end"]) if CAPTIONS.exists() else ""

    if captions:
        (CLIPS_DIR / f"{clip['name']}.srt").write_text(captions)


def describe(clip, tracked, info):
    if (clip["width"], clip["height"]) == (info["width"], info["height"]):
        framing = "in the video's own frame"
    elif tracked:
        framing = "cropped to follow the face"
    elif clip["focus"] != "face":
        framing = f"cropped at focus {clip['focus']:g}"
    else:
        framing = "cropped from the middle, since no face was found near it"

    return f"clip {clip['name']}: {clip['start']:.2f}-{clip['end']:.2f}s of the base at {clip['width']}x{clip['height']}, {framing}"
