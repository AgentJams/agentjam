"""Makes treated copies of a shot's plate: the background blurred, dimmed, desaturated or tinted.

The blur leaves the speaker out, so none of them smears into the background around their edge: the
plate is multiplied by the inverse of the matte, blurred, and divided by the blurred inverse matte.
Layered under the shot's cutout, a treated plate keeps the speaker sharp and untouched, and fading
its opacity moves between the looks. With `subject`, the speaker is merged back in, for a finished
video that needs nothing layered between them and the background.
"""

import re

import matte
from common import FPS, fail, ffmpeg, load_shot, require_footage, require_own_frames, shot_dir, write_json

PLATE_NAME = r"[a-z0-9][a-z0-9-]{0,23}"
PLATE_CRF = 14
MAX_BLUR = 80


def parse_tint(tint):
    match = re.fullmatch(r"#([0-9a-fA-F]{6}):(0(?:\.\d+)?|1(?:\.0+)?)", tint)

    if not match:
        fail('Write a tint as a hex colour and a strength from 0 to 1, such as "#101418:0.4"')

    return f"0x{match.group(1)}", float(match.group(2))


def treatment(blur, dim, desaturate, tint, size):
    """Builds the ffmpeg filters that treat a plate's background, reading [plate] and [matte]."""

    steps = []
    background = "plate"

    if blur > 0:
        steps += [
            "[matte]negate,split=3[away][away_alpha][away_blur]",
            "[plate][away]premultiply=inplace=0[held]",
            f"[held]gblur=sigma={blur}:steps=2[spread]",
            f"[away_blur]gblur=sigma={blur}:steps=2[spread_alpha]",
            "[spread][spread_alpha]unpremultiply=inplace=0[filled]",
            "[away_alpha]nullsink",
        ]
        background = "filled"

    grade = f"eq=brightness={-dim * 0.5:.3f}:contrast={1 - dim * 0.35:.3f}:saturation={1 - desaturate:.3f}"
    steps.append(f"[{background}]{grade}[graded]")
    background = "graded"

    if tint:
        colour, strength = parse_tint(tint)
        steps += [
            f"color=c={colour}:s={size[0]}x{size[1]}:r={FPS}[wash]",
            f"[graded][wash]blend=all_mode=normal:all_opacity={strength}:shortest=1[tinted]",
        ]
        background = "tinted"

    return steps, background


def make(shot_id, name, blur, dim, desaturate, tint, subject):
    """Writes shots/<id>/plate-<name>.mp4, the shot's plate with its background treated."""

    require_footage("treat")

    if not re.fullmatch(PLATE_NAME, name):
        fail("Name the plate in lowercase letters, digits and dashes, such as soft or dim")

    if not 0 <= blur <= MAX_BLUR or not 0 <= dim <= 1 or not 0 <= desaturate <= 1:
        fail(f"Blur runs from 0 to {MAX_BLUR} pixels, dim and desaturate from 0 to 1")

    shot = load_shot(shot_id)
    directory = shot_dir(shot_id)
    needs_matte = blur > 0 or subject

    require_own_frames(shot, "treat")

    if needs_matte and not (directory / "matte.mp4").exists():
        matte.cutout(shot_id)

    size = (shot["width"], shot["height"])
    steps, background = treatment(blur, dim, desaturate, tint, size)
    graph = ["[0:v]format=gbrp[plate]"]
    inputs = ["-i", directory / "plate.mp4"]

    if needs_matte:
        inputs += ["-i", directory / "matte.mp4"]
        graph.append("[1:v]format=gray,split=2[matte][keep]")

    graph += steps

    if subject:
        graph.append(f"[{background}]format=gbrp[under];[0:v]format=gbrp[sharp];[under][sharp][keep]maskedmerge[out]")
    else:
        graph.append(f"[{background}]null[out]")

        if needs_matte:
            graph.append("[keep]nullsink")

    if not blur and needs_matte:
        graph.append("[matte]nullsink")

    output = directory / f"plate-{name}.mp4"

    ffmpeg(
        *inputs, "-filter_complex", ";".join(graph), "-map", "[out]", "-an",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", str(PLATE_CRF), "-g", str(FPS), "-pix_fmt", "yuv420p", output,
    )

    recipe = {"name": name, "blur": blur, "dim": dim, "desaturate": desaturate, "tint": tint, "subject": subject}
    shot = load_shot(shot_id)
    plates = [plate for plate in shot.get("plates", []) if plate["name"] != name]

    write_json(directory / "shot.json", {**shot, "plates": [*plates, recipe]})
    layering = (
        "It holds the sharp speaker over the treated background: layer it over plate.mp4 and fade its opacity."
        if subject
        else "Layer it over plate.mp4 and under the cutout, and fade its opacity."
    )

    print(f"Wrote {output.name} for {shot_id}. {layering}")
