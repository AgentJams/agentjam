"""Makes, looks at and renders shots: HyperFrames compositions that each own a span of the base.

A shot is a directory, project/shots/<id>, holding the composition the editor writes (index.html)
beside what `new` derives for it: plate.mp4, the base's frames over its span, which the composition
plays under its graphics; words.json and faces.json, what is said and where the face is, in seconds
of the shot; and links to the vendored libraries and fonts (studio/), the page helpers (kit.js) and
the design tokens (tokens.css). A full shot renders to render.mp4, which replaces its span of the base. An overlay
shot renders without its footage to render.webm, a transparent layer laid over whatever is under it. A clip shot is
an overlay made for one clip in clips.json alone, at the clip's size, whose plate and faces are the base's under the
clip's crop.
"""

import contextlib
import fcntl
import hashlib
import os
import re
import shutil
import time
from pathlib import Path

import cv2

import clips
import matte
import plate
from common import (
    BASE,
    DERIVED_SHOT_FILES,
    FPS,
    PROJECT,
    SHOT_ID,
    SHOTS,
    SKILLS,
    STUDIO,
    TOKENS,
    all_shots,
    base_info,
    compact,
    fail,
    ffmpeg,
    hyperframes,
    load_shot,
    on_frame,
    probe,
    read_json,
    relative,
    shot_dir,
    write_json,
)
from sheet import spread, tile

DEFAULT_STARTER = "composition-authoring/shot"
KIT = Path(__file__).with_name("kit.js")
MIN_SHOT_SECONDS = 0.4
PLATE_CRF = 14
RENDER_CRF = 15
RENDER_WORKERS = 4
CHROME_SLOTS = 3
SNAPSHOT_TIMEOUT_SECONDS = 240
RENDER_SECONDS_PER_FRAME = 1.5
RENDER_QUEUE_SECONDS = 900
DEFAULT_SNAP_FRAMES = 6
AUTHORED_SUFFIXES = {".html", ".css", ".js", ".svg", ".json", ".png", ".jpg", ".jpeg", ".webp"}
RECORD_FILES = {"shot.json", "render.json"}
LAYER_COPY = "layer"
TRANSPARENT_PAGE = "html, body { background: transparent !important; }"
FOOTAGE_ELEMENT = re.compile(r"<video\b[^>]*\bclass=\"[^\"]*\bfootage\b[^\"]*\"[^>]*>\s*</video>", re.S)


@contextlib.contextmanager
def chrome_slot():
    """Holds one of CHROME_SLOTS, so shots built side by side don't start more browsers than memory holds."""

    handles = [open(f"/tmp/vid-chrome-{index}.lock", "w") for index in range(CHROME_SLOTS)]
    held = None

    try:
        for handle in handles:
            with contextlib.suppress(BlockingIOError):
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                held = handle
                break

        if held is None:
            held = handles[os.getpid() % CHROME_SLOTS]
            fcntl.flock(held, fcntl.LOCK_EX)

        yield
    finally:
        for handle in handles:
            handle.close()


def starter(name):
    path = SKILLS / name.replace("/", "/starters/", 1)
    path = path.with_suffix(".html")

    if not path.exists():
        known = sorted(f"{found.parent.parent.name}/{found.stem}" for found in SKILLS.glob("*/starters/*.html"))
        fail(f"There is no starter named {name}. Starters: {', '.join(known) or 'none'}")

    return path.read_text()


def link(path, target):
    if path.is_symlink() or path.exists():
        path.unlink()

    path.symlink_to(target)


def derive(shot):
    """Writes what a shot's composition reads beside it: the plate, the words and faces, and the links."""

    info = base_info()
    crop = ["-vf", clips.shot_crop(shot, clips.find(shot["clip"], info), info)] if shot.get("clip") else []

    ffmpeg(
        "-ss", f"{max(0.0, shot['start'] - 0.25 / FPS):.5f}", "-i", BASE, *crop, "-frames:v", str(shot["frames"]), "-an",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", str(PLATE_CRF), "-g", str(FPS), "-pix_fmt", "yuv420p",
        SHOTS / shot["id"] / "plate.mp4",
    )

    return link_footage(shot)


def shot_faces(shot, info):
    """Returns where the face is over a shot's span, in seconds and pixels of the shot, or none for a clip shot whose clip is gone."""

    start, end = shot["start"], shot["end"]

    if shot.get("clip"):
        clip = next((clip for clip in clips.load(info) if clip["name"] == shot["clip"]), None)

        return clips.shot_faces(shot, clip, info) if clip else []

    return [
        {
            "t": round(face["t"] - start, 3),
            "x": round(face["x"] * shot["width"]),
            "y": round(face["y"] * shot["height"]),
            "w": round(face["w"] * shot["width"]),
            "h": round(face["h"] * shot["height"]),
        }
        for face in info["faces"]
        if start <= face["t"] < end
    ]


def link_footage(shot):
    """Writes a shot's words and faces and links its libraries, fonts, helpers and tokens: all it reads but its frames."""

    directory = SHOTS / shot["id"]
    info = base_info()
    start, end = shot["start"], shot["end"]
    words = [
        {"word": word["word"], "start": round(word["start"] - start, 3), "end": round(word["end"] - start, 3)}
        for word in info["words"]
        if start <= word["start"] < end
    ]
    faces = shot_faces(shot, info)

    write_json(directory / "words.json", words)
    write_json(directory / "faces.json", faces)
    link(directory / "studio", STUDIO / "web")
    link(directory / "kit.js", KIT)
    link(directory / "tokens.css", os.path.relpath(TOKENS, directory))

    return words, faces


def face_box(faces):
    """Returns the box the face stays within over a shot, in the page's pixels, or None when no face was found."""

    if not faces:
        return None

    left = min(face["x"] for face in faces)
    top = min(face["y"] for face in faces)

    return {
        "x": left,
        "y": top,
        "w": max(face["x"] + face["w"] for face in faces) - left,
        "h": max(face["y"] + face["h"] for face in faces) - top,
    }


def describe(shot, words, faces):
    lines = [
        f"Shot {shot['id']} covers {shot['start']:.2f}-{shot['end']:.2f}s of the base: {shot['duration']:.2f}s, "
        f"{shot['frames']} frames at {shot['width']}x{shot['height']}. Times inside it start at 0.",
    ]

    if shot.get("clip"):
        lines.append(f"It is laid over clip {shot['clip']} alone, framed as that clip's crop, and the whole video never shows it.")

    if words:
        lines.append("Said in it: " + " ".join(f"{word['word']}@{word['start']:.2f}" for word in words))
    else:
        lines.append("Nothing is said in it.")

    if box := face_box(faces):
        right = box["x"] + box["w"]

        lines.append(
            f"The face stays within x {box['x']}-{right}, y {box['y']}-{box['y'] + box['h']}, leaving {box['x']}px free "
            f"on its left and {shot['width'] - right}px on its right."
        )
    else:
        lines.append("No face was found in it.")

    return "\n".join(lines)


def rederive(shot):
    """Derives everything a shot reads from the footage: its plate and words, then its cutout and treated plates."""

    words, faces = derive(shot)

    if shot.get("matte"):
        matte.cutout(shot["id"])

    for recipe in shot.get("plates", []):
        plate.make(shot["id"], recipe["name"], recipe["blur"], recipe["dim"], recipe["desaturate"], recipe["tint"], recipe["subject"])

    return words, faces


def retime(shot, earlier):
    """Moves a shot that exists onto a new span, keeping its page and making its cutout and plates again."""

    directory = SHOTS / shot["id"]

    write_json(directory / "shot.json", {**shot, "matte": earlier.get("matte", False), "plates": earlier.get("plates", [])})

    words, faces = rederive(load_shot(shot["id"]))

    print(describe(shot, words, faces))

    if earlier.get("frames") != shot["frames"]:
        print(
            f"Its page was written for {earlier.get('duration', 0):g}s and the shot now runs {shot['duration']:g}s: set the "
            f"root's data-duration to {shot['duration']:g} and retime what the page animates."
        )

    print(f"The page in {relative(directory / 'index.html')} is as it was. Check it with `vid snap {shot['id']}`, then render it again.")


def new(shot_id, start, end, starter_name, overlay, force, keep_page, clip_name):
    """Makes a shot over a span of the base from a starter composition, and describes what is in it.

    With `keep_page`, a shot that exists keeps its page and is only moved onto the span, which is how
    a shot follows the footage after a cut. With `clip_name`, the shot is an overlay of that clip alone,
    and a moved clip shot stays its clip's unless another is named.
    """

    if not re.fullmatch(SHOT_ID, shot_id):
        fail("Name the shot in lowercase letters, digits and dashes, such as stone-age")

    if not TOKENS.exists():
        fail("Write project/tokens.css first: the design tokens every shot links")

    info = base_info()
    start, end = on_frame(start), on_frame(min(end, info["duration"]))

    if start < 0 or end - start < MIN_SHOT_SECONDS:
        fail(f"A shot spans at least {MIN_SHOT_SECONDS}s inside the base, which runs 0-{info['duration']:.2f}s")

    directory = SHOTS / shot_id
    earlier = read_json(directory / "shot.json") if keep_page and (directory / "index.html").exists() else None
    clip_name = clip_name or (earlier or {}).get("clip")
    clip = clips.find(clip_name, info) if clip_name else None
    overlay = overlay or clip is not None or (earlier is not None and earlier["layer"] == "overlay")

    if directory.exists() and not force and earlier is None:
        fail(f"Shot {shot_id} exists. Edit it, pass --keep-page to move it onto this span, or --force to make it again from the starter")

    if clip and not clip["start"] <= start < end <= clip["end"]:
        fail(f"A shot of clip {clip['name']} lies inside it, and the clip spans {clip['start']:.2f}-{clip['end']:.2f}s of the base")

    if not overlay:
        clashes = [
            other for other in all_shots()
            if other["id"] != shot_id and other["layer"] == "full" and other["start"] < end and start < other["end"]
        ]

        if clashes:
            spans = ", ".join(f"{other['id']} ({other['start']:.2f}-{other['end']:.2f}s)" for other in clashes)
            fail(f"Full shots can't overlap, and this span overlaps {spans}. Change the span, or pass --overlay for a layer on top")

    frames = int(round((end - start) * FPS))
    shot = {
        "id": shot_id,
        "start": start,
        "end": end,
        "duration": round(frames / FPS, 4),
        "frames": frames,
        "width": clip["width"] if clip else info["width"],
        "height": clip["height"] if clip else info["height"],
        "fps": FPS,
        "layer": "overlay" if overlay else "full",
        "matte": False,
        "plates": [],
        "cut": info["keep"],
        **({"clip": clip["name"]} if clip else {}),
    }

    if earlier is not None:
        retime(shot, earlier)
        return

    page = starter(starter_name)

    if clip and "cutout.webm" in page:
        fail(f"Starter {starter_name} cuts the speaker out, which a clip shot can't: pick one that draws over the footage")

    shutil.rmtree(directory, ignore_errors=True)
    directory.mkdir(parents=True)
    write_json(directory / "shot.json", shot)

    words, faces = derive(shot)
    replacements = {
        "__ID__": shot_id,
        "__DURATION__": f"{shot['duration']:g}",
        "__WIDTH__": str(shot["width"]),
        "__HEIGHT__": str(shot["height"]),
        "__WORDS__": compact(words),
        "__FACE__": compact(face_box(faces)),
    }

    for placeholder, value in replacements.items():
        page = page.replace(placeholder, value)

    (directory / "index.html").write_text(page)
    print(describe(shot, words, faces))

    if "cutout.webm" in page:
        matte.cutout(shot_id)

    print(f"Write the composition in {relative(directory / 'index.html')}, then `vid check {shot_id}` and `vid snap {shot_id}`.")


def restore():
    """Derives every shot's plate, words, cutout and treated plates again, after the project was unpacked.

    A shot's render stays current through it, since `signature` doesn't read what is derived here.
    """

    for shot in all_shots():
        rederive(shot)
        print(f"Restored {shot['id']}")


def relink():
    """Writes every shot's words, faces and links after the project was unpacked, leaving its frames to `ready`."""

    for shot in all_shots():
        if not predates_cut(shot):
            link_footage(shot)


def missing_footage(shot):
    directory = SHOTS / shot["id"]
    needed = ["plate.mp4", *(["cutout.webm"] if shot.get("matte") else []), *(f"plate-{recipe['name']}.mp4" for recipe in shot.get("plates", []))]

    return [name for name in needed if not (directory / name).exists()]


def ready(shot_id):
    """Derives a shot's plate, cutout and treated plates when an unpack left them out, so only shots an edit touches pay for them."""

    shot = load_shot(shot_id)

    if predates_cut(shot) or not missing_footage(shot):
        return

    started = time.monotonic()

    rederive(shot)
    print(f"Derived the footage of {shot_id} from the base again in {time.monotonic() - started:.0f}s.")


def predates_cut(shot):
    keep = base_info()["keep"]

    return shot.get("cut", keep) != keep


def on_current_cut(shot):
    """Refuses a shot made before the footage was cut, whose plate and word timings belong to the earlier base."""

    if predates_cut(shot):
        fail(
            f"Shot {shot['id']} was made before the footage was cut, so its footage and word timings are out of date. "
            f"Move it onto its new span with `vid new {shot['id']} --start S --end E --keep-page`, or start it over with --force"
        )

    return shot


def snap(shot_id, at, frames, start, end):
    """Captures frames of a shot's composition into one sheet, and prints the sheet for the editor to view."""

    shot = on_current_cut(load_shot(shot_id))
    directory = shot_dir(shot_id)
    last = shot["duration"] - 1 / FPS
    times = at or spread(start or 0.0, min(end or shot["duration"], shot["duration"]), frames or DEFAULT_SNAP_FRAMES)
    times = [round(min(max(seconds, 0.0), last), 3) for seconds in times]
    output = directory / "snaps" / "frames"

    shutil.rmtree(output, ignore_errors=True)

    with chrome_slot():
        hyperframes(
            ["snapshot", ".", "--at", ",".join(f"{seconds:g}" for seconds in times), "--output", "snaps/frames", "--no-end"],
            cwd=directory,
            timeout=SNAPSHOT_TIMEOUT_SECONDS,
        )

    images = [cv2.imread(str(path)) for path in sorted(output.glob("frame-*.png"))]

    if len(images) != len(times):
        fail(f"HyperFrames captured {len(images)} of {len(times)} frames; run `vid check {shot_id}` for what is wrong")

    sheet = directory / "snaps" / "sheet.jpg"

    tile(images, [f"{seconds:.2f}s  (base {shot['start'] + seconds:.2f}s)" for seconds in times], sheet)
    print(f"view: {relative(sheet)}")


def signature(shot):
    """Hashes what a shot renders from, so a render made before a later edit reads as stale.

    The cutout and the treated plates count by how they are made rather than by their bytes, so a
    render stays current when a project is unpacked and they are derived again.
    """

    directory = SHOTS / shot["id"]
    made_from = [shot["start"], shot["end"], shot["layer"], shot.get("cut"), shot.get("matte", False), shot.get("plates", [])]

    # WARNING: only a clip shot hashes its clip and size, so a render packed before clips existed stays current.
    if shot.get("clip"):
        made_from.append([shot["clip"], shot["width"], shot["height"]])

    digest = hashlib.sha1(compact(made_from).encode())
    authored = sorted(
        path for path in directory.iterdir()
        if path.is_file() and not path.is_symlink() and path.suffix in AUTHORED_SUFFIXES and path.name not in DERIVED_SHOT_FILES | RECORD_FILES
    )

    for path in [*authored, TOKENS]:
        digest.update(path.name.encode())
        digest.update(path.read_bytes())

    return digest.hexdigest()


def render_state(shot):
    directory = SHOTS / shot["id"]
    output = directory / ("render.webm" if shot["layer"] == "overlay" else "render.mp4")
    record = directory / "render.json"

    if not output.exists() or not record.exists():
        return "not rendered"

    made = read_json(record)

    if made["signature"] != signature(shot) or predates_cut(shot):
        return "stale"

    return "draft" if made["draft"] else "rendered"


def layer_copy(directory):
    """Copies a shot beside itself without its footage, so its graphics render alone over transparency."""

    copy = directory / LAYER_COPY

    shutil.rmtree(copy, ignore_errors=True)
    copy.mkdir()

    # WARNING: HyperFrames serves nothing from a hidden folder, and a link to a link as missing, so the
    # copy has a plain name and each entry links to the file itself.
    for path in directory.iterdir():
        if path.name not in {LAYER_COPY, "index.html", "snaps", ".hyperframes"} and not path.name.startswith("render."):
            (copy / path.name).symlink_to(path.resolve())

    page = FOOTAGE_ELEMENT.sub("", (directory / "index.html").read_text())

    (copy / "index.html").write_text(page.replace("</head>", f"<style>{TRANSPARENT_PAGE}</style></head>", 1))

    return copy


def render(shot_id, draft):
    """Renders a shot at full size: render.mp4 for a full shot, render.webm with alpha for an overlay."""

    shot = on_current_cut(load_shot(shot_id))
    directory = shot_dir(shot_id)
    overlay = shot["layer"] == "overlay"
    output = directory / ("render.webm" if overlay else "render.mp4")
    quality = ["--quality", "draft"] if draft else ["--quality", "looks", "--crf", str(RENDER_CRF)]
    form = ["--format", "webm"] if overlay else []
    source = layer_copy(directory) if overlay else directory
    started = time.monotonic()

    output.unlink(missing_ok=True)

    # WARNING: HyperFrames runs one render at a time and makes the others wait their turn, so the
    # time allowed covers the queue of a wave of shots as well as this shot's own frames.
    try:
        hyperframes(
            [
                "render", ".", "--output", str(output), *form, *quality,
                "--workers", str(RENDER_WORKERS), "--quiet", "--include-outside-files",
            ],
            cwd=source,
            timeout=RENDER_QUEUE_SECONDS + shot["frames"] * RENDER_SECONDS_PER_FRAME,
        )
    finally:
        if overlay:
            shutil.rmtree(source, ignore_errors=True)

    if not output.exists():
        fail(f"HyperFrames wrote no render; run `vid check {shot_id}` for what is wrong")

    seconds = time.monotonic() - started

    if not overlay:
        rendered = probe(output)
        frames = int(round(rendered["duration"] * rendered["fps"]))

        if abs(frames - shot["frames"]) > 1:
            fail(
                f"The render runs {frames} frames but the shot has {shot['frames']}: set the root's data-duration "
                f"to {shot['duration']:g}"
            )

    write_json(directory / "render.json", {"signature": signature(shot), "draft": draft, "seconds": round(seconds, 1)})

    print(f"Rendered {relative(output)} in {seconds:.0f}s.")


def status():
    """Prints the base, the shots and how far each has got, for the editor to see where the edit stands."""

    info = base_info()
    done, total, running = matte.progress()
    kept = info["duration"] < info["sourceDuration"] - 0.05

    print(
        f"Base: {info['duration']:.2f}s, {info['width']}x{info['height']} at {FPS} fps"
        + (f", cut from {len(info['keep'])} spans of the {info['sourceDuration']:.2f}s source" if kept else ", the whole source")
    )

    if info.get("canvas"):
        print("Canvas: blank and silent, with nothing to matte")
    else:
        print(f"Matte: {done} of {total} chunks ready" + (", worker running" if running else ""))

    print(f"Tokens: {'project/tokens.css' if TOKENS.exists() else 'missing'}")

    shots = all_shots()

    if not shots:
        print("Shots: none yet")

    for shot in shots:
        extras = [
            name
            for name, held in (("cutout", shot.get("matte")), (f"{len(shot.get('plates', []))} plates", shot.get("plates")), (f"clip {shot.get('clip')}", shot.get("clip")))
            if held
        ]
        print(
            f"  {shot['id']:<24} {shot['start']:7.2f}-{shot['end']:7.2f}s  {shot['layer']:<7} {render_state(shot):<12}"
            + (f" [{', '.join(extras)}]" if extras else "")
        )

    final = PROJECT / "out" / "final.mp4"

    print(f"Final: {relative(final) if final.exists() else 'not assembled'}")
