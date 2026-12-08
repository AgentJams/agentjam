"""Checks a shot's composition without rendering it, so most mistakes cost seconds instead of a render.

Three passes, each reported as short lines the editor can act on:

1. The contract: the root spans the shot at the footage's size, and every file the page plays exists.
2. HyperFrames' own check (lint, runtime, layout, contrast, craft), minus findings that only say
   footage fills the frame.
3. What the page shows at sampled times, read from its DOM: text running off the frame, hidden
   behind the speaker or too small, letters cut by a box that clips them, colours and fonts that
   aren't design tokens, and the text the caller expects to see together at a time.

Errors exit with 1. The findings and what was on screen are also saved as check.json beside the shot.
"""

import json
import math
import os
import re
import subprocess
from pathlib import Path

from common import (
    FPS,
    HYPERFRAMES_ENV,
    HYPERFRAMES_ROOT,
    PROJECT,
    TOKENS,
    chrome,
    fail,
    load_shot,
    read_json,
    shot_dir,
    studio_fonts,
    tail,
    write_json,
)
from matte import decode
from shot import chrome_slot

CHECK_TIMEOUT_SECONDS = 180
PROBE_TIMEOUT_SECONDS = 90
SAMPLES = 12
COLOR_TOLERANCE = 10
NEUTRALS = ["#000000", "#ffffff"]
SEEN_OPACITY = 0.9
SEEN_FRACTION = 0.9
PRESENT_OPACITY = 0.5
PRESENT_FRACTION = 0.3
IN_FRAME_FRACTION = 0.98
CUT_PADDING_STEP_EM = 0.05
HIDDEN_BEHIND_SUBJECT = 0.75
SUBJECT_ALPHA = 128
MAX_LINES_PER_KIND = 6
IGNORED_FINDINGS = {"canvas_covered", "audio_none", "nested_structure_needs_subcomposition", "container_overflow"}
FOREIGN_REFERENCE = re.compile(r";? see references/\S+")
FOOTAGE_SELECTOR = re.compile(r"^#(plate|cutout)\b")
HYPERFRAMES_SECTIONS = ["lint", "runtime", "layout", "contrast", "craft"]
ATTRIBUTE = re.compile(r'([\w-]+)="([^"]*)"')
CUSTOM_PROPERTY = re.compile(r"--([\w-]+)\s*:\s*([^;}]+)")
HEX_COLOR = re.compile(r"#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b")
RGB_COLOR = re.compile(r"rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)")
BRIEF = PROJECT / "brief.json"


def hex_color(text):
    """Reads the first hex or rgb() colour in a CSS value as #rrggbb, or None when it holds neither."""

    if match := HEX_COLOR.search(text):
        digits = match.group(1)
        digits = "".join(digit * 2 for digit in digits) if len(digits) == 3 else digits[:6]

        return f"#{digits.lower()}"

    if match := RGB_COLOR.search(text):
        return "#" + "".join(f"{int(channel):02x}" for channel in match.groups())

    return None


def channels(color):
    return [int(color[index : index + 2], 16) for index in (1, 3, 5)]


def near(color, other):
    return max(abs(a - b) for a, b in zip(channels(color), channels(other))) <= COLOR_TOLERANCE


def tokens():
    """Reads the design tokens: the colours and the font families the shots may use, by token name."""

    if not TOKENS.exists():
        fail("Write project/tokens.css first: the design tokens every shot links")

    colors, fonts = {}, {}

    for name, value in CUSTOM_PROPERTY.findall(re.sub(r"/\*.*?\*/", "", TOKENS.read_text(), flags=re.S)):
        if "font" in name and not re.search(r"size|weight|spacing|height", name):
            fonts[name] = value.split(",")[0].strip().strip("\"'")
        elif color := hex_color(value):
            colors[name] = color

    return colors, fonts


def normalized(text):
    return re.sub(r"[^a-z0-9]+", "", text.lower())


def contract(shot, directory):
    """Checks the page against the shot it belongs to: its root's span and size, and the files it plays."""

    page = (directory / "index.html").read_text()
    root = next((tag for tag in re.findall(r"<[a-z][^>]*>", page) if "data-composition-id" in tag), None)

    if root is None:
        return ["The page has no root element with data-composition-id, so HyperFrames has nothing to render."]

    problems = []
    attributes = dict(ATTRIBUTE.findall(root))
    expected = {"data-width": shot["width"], "data-height": shot["height"], "data-duration": shot["duration"], "data-start": 0}

    for name, value in expected.items():
        if not re.fullmatch(r"\d+(\.\d+)?", attributes.get(name, "")) or abs(float(attributes[name]) - value) > 1.5 / FPS:
            problems.append(f"The root's {name} is {attributes.get(name, 'missing')} but the shot needs {value:g}.")

    if f'__timelines["{attributes.get("data-composition-id")}"]' not in page.replace("'", '"'):
        problems.append(
            f'The timeline isn\'t registered as window.__timelines["{attributes.get("data-composition-id")}"], '
            "so nothing would animate."
        )

    for source in re.findall(r'<(?:video|audio|img|script|link)\b[^>]*?\b(?:src|href)="([^"#?]+)', page):
        if not re.match(r"[a-z]+:", source) and not (directory / source).exists():
            hint = " Run `vid matte` to make it." if source == "cutout.webm" else ""
            problems.append(f"The page loads {source}, which doesn't exist beside it.{hint}")

    if re.search(r"https?://", re.sub(r"xmlns(:\w+)?=\"[^\"]*\"", "", page)):
        problems.append("The page refers to a URL, and the sandbox is offline: use the files under studio/ instead.")

    for stylesheet in ("tokens.css", "studio/fonts.css"):
        if f'href="{stylesheet}"' not in page:
            problems.append(f"The page doesn't link {stylesheet}, so its type and colours can't come from the design tokens.")

    return problems


def hyperframes_findings(directory):
    """Runs HyperFrames' check and keeps its errors and warnings that aren't about footage filling the frame."""

    done = subprocess.run(
        ["hyperframes", "check", ".", "--json"],
        cwd=directory,
        env={**os.environ, **HYPERFRAMES_ENV},
        capture_output=True,
        text=True,
        timeout=CHECK_TIMEOUT_SECONDS,
    )

    try:
        report = json.loads(done.stdout)
    except json.JSONDecodeError:
        return [f"HyperFrames could not check the page:\n{tail(done.stderr or done.stdout, 600)}"], []

    errors, warnings = [], []

    for section in HYPERFRAMES_SECTIONS:
        for finding in report.get(section, {}).get("findings", []):
            footage = FOOTAGE_SELECTOR.match(finding.get("containerSelector", "")) or FOOTAGE_SELECTOR.match(finding.get("selector", ""))

            if finding["code"] in IGNORED_FINDINGS or finding["severity"] == "info" or (finding["code"] == "text_occluded" and footage):
                continue

            where = f" at {float(finding['time']):.2f}s" if "time" in finding else ""
            what = f' "{finding["text"][:40]}"' if finding.get("text") else f" {finding.get('selector', '')}"
            advice = FOREIGN_REFERENCE.sub("", f"{finding['message']} {finding.get('fixHint', '')}").strip()
            line = f"{section}/{finding['code']}{where}{what}: {advice}"

            (errors if finding["severity"] == "error" else warnings).append(line)

    return errors, warnings


def probe_page(directory, shot, times):
    """Reads what the page shows at each time, through probe.mjs."""

    done = subprocess.run(
        [
            "node", str(Path(__file__).with_name("probe.mjs")), str(directory), str(shot["width"]), str(shot["height"]),
            ",".join(f"{seconds:g}" for seconds in times),
        ],
        env={**os.environ, "HYPERFRAMES_ROOT": str(HYPERFRAMES_ROOT), "VID_CHROME": str(chrome())},
        capture_output=True,
        text=True,
        timeout=PROBE_TIMEOUT_SECONDS,
    )

    if done.returncode != 0:
        fail(f"The page could not be opened:\n{tail(done.stderr, 600)}")

    return json.loads(done.stdout)


def behind_subject(directory, shot, sample):
    """Adds to each text under the cutout how much of its box the speaker covers at the sample's time."""

    under = [text for text in sample["texts"] if "cutout.webm" in text["under"] and text["opacity"] >= PRESENT_OPACITY]

    if not under or not (directory / "matte.mp4").exists():
        return

    size = (shot["width"], shot["height"])
    frame = min(int(round(sample["time"] * FPS)), shot["frames"] - 1)
    alpha = next(decode(directory / "matte.mp4", frame, 1, "gray", 1, size), None)

    if alpha is None:
        return

    for text in under:
        left, top, right, bottom = (max(0, value) for value in text["box"])
        region = alpha[top:bottom, left:right]
        text["covered"] = round(float((region >= SUBJECT_ALPHA).mean()), 2) if region.size else 0.0


def present(text):
    return text["opacity"] >= PRESENT_OPACITY and text["shown"] >= PRESENT_FRACTION


def seen(text):
    return (
        text["opacity"] >= SEEN_OPACITY
        and text["shown"] >= SEEN_FRACTION
        and text["inFrame"] >= IN_FRAME_FRACTION
        and text.get("covered", 0) < HIDDEN_BEHIND_SUBJECT
    )


def parse_expectation(expectation):
    texts, _, time = expectation.partition("@")

    return [part.strip() for part in texts.split("|") if part.strip()], float(time) if time else None


def expectation_problems(expectations, samples):
    """Checks each expectation: every one of its texts fully visible at once, at its time or at some sampled time."""

    problems = []
    on_screen = {sample["time"]: normalized(" ".join(text["text"] for text in sample["texts"] if seen(text))) for sample in samples}

    for expectation in expectations:
        parts, time = parse_expectation(expectation)
        nearest = min(on_screen, key=lambda sampled: abs(sampled - time)) if time is not None else None
        candidates = [on_screen[nearest]] if time is not None else list(on_screen.values())

        if any(all(normalized(part) in visible for part in parts) for visible in candidates):
            continue

        missing = [part for part in parts if not any(normalized(part) in visible for visible in candidates)]
        details = []

        for part in missing or parts:
            times = [seconds for seconds, visible in on_screen.items() if normalized(part) in visible]
            details.append(f'"{part}" ' + (f"is fully visible only from {times[0]:g}s to {times[-1]:g}s" if times else "is never fully visible"))

        when = f"at {time:g}s" if time is not None else "at any one sampled time"
        wanted = "it" if len(parts) == 1 else f"all {len(parts)} texts together"
        problems.append(f"Expected {wanted} fully visible {when}, but {'; '.join(details)}.")

    return problems


def shown_problems(shot, samples, colors, fonts):
    """Checks what the samples show against the frame, the speaker and the design tokens."""

    errors = {}
    palette = [*colors.values(), *NEUTRALS]
    families = {family.lower() for family in fonts.values()}
    token_list = ", ".join(f"--{name} {color}" for name, color in colors.items()) or "none"

    for sample in samples:
        at = f"at {sample['time']:g}s"

        for text in filter(present, sample["texts"]):
            label = f'"{text["text"][:40]}"'

            if text["inFrame"] < IN_FRAME_FRACTION and not text["bleeds"]:
                left, top, right, bottom = text["box"]
                errors.setdefault(
                    f"{label} runs off the {shot['width']}x{shot['height']} frame (x {left}-{right}, y {top}-{bottom}). "
                    "Shrink or move it, or mark type that is meant to bleed with data-bleed.",
                    at,
                )

            if text.get("covered", 0) >= HIDDEN_BEHIND_SUBJECT:
                errors.setdefault(
                    f"{label} is behind the speaker, who covers {text['covered']:.0%} of it. Move it where they cross "
                    "only part of it, such as above the shoulders with the head overlapping.",
                    at,
                )

            if not any(near(text["color"], color) for color in palette):
                errors.setdefault(f"{label} is coloured {text['color']}, which isn't a design token. Tokens: {token_list}.", at)

            if text["font"].lower() not in families:
                errors.setdefault(
                    f'{label} is set in {text["font"]}, which isn\'t a font token. Fonts: {", ".join(sorted(fonts.values()))}.', at
                )

        for paint in sample["paints"]:
            if not any(near(paint["color"], color) for color in palette):
                errors.setdefault(
                    f"The {paint['kind']} of {paint['element']} is {paint['color']}, which isn't a design token. Tokens: {token_list}.", at
                )

    return [f"{line} (first {at})" for line, at in errors.items()]


def cut_problems(samples):
    """Finds letters cut by a box that clips to its own edges and is shorter than they are, once for each such box."""

    found = {}

    for sample in samples:
        for text in filter(present, sample["texts"]):
            if cut := text.get("cut"):
                found.setdefault((cut["by"], cut["how"], cut["side"]), (sample["time"], text))

    problems = []

    for time, text in found.values():
        cut = text["cut"]
        padding = math.ceil(cut["needs"] / CUT_PADDING_STEP_EM + 1) * CUT_PADDING_STEP_EM
        problems.append(
            f'"{text["text"][:40]}" loses {cut["pixels"]}px off the {cut["side"]} of its letters: {cut["by"]} clips to its own box '
            f'({cut["how"]}), and the letters reach past it. Grow that box without moving it, with padding-{cut["side"]}: '
            f'{padding:.2f}em and margin-{cut["side"]}: -{padding:.2f}em, or add data-bleed if the crop is meant. (first at {time:g}s)'
        )

    return problems


def token_problems(colors, fonts):
    """Checks the design tokens themselves: fonts the studio has, and every colour the brief asks for."""

    available = {family.lower() for family in studio_fonts()}
    problems = [
        f"tokens.css sets --{name} to {family}, a font the studio doesn't have. Run `vid fonts` for the ones it has."
        for name, family in fonts.items()
        if family.lower() not in available
    ]

    if not fonts:
        problems.append("tokens.css has no font tokens. Name the fonts as --font-display and --font-body.")

    if BRIEF.exists():
        problems += [
            f"tokens.css is missing the brief's {color['role']} colour {color['hex']}."
            for color in read_json(BRIEF).get("theme", {}).get("colors", [])
            if not any(near(color["hex"].lower(), token) for token in colors.values())
        ]

    return problems


def sample_times(shot, expectations, at):
    last = shot["duration"] - 1 / FPS
    spread = [shot["duration"] * (index + 0.5) / SAMPLES for index in range(SAMPLES)]
    expected = [time for _, time in map(parse_expectation, expectations) if time is not None]

    for time in expected:
        if not 0 <= time <= shot["duration"]:
            fail(f"An expectation is at {time:g}s, outside the shot, which runs 0-{shot['duration']:g}s")

    return sorted({round(min(max(seconds, 0.0), last), 3) for seconds in [*(at or spread), *expected]})


def inspect(shot_id, times):
    shot = load_shot(shot_id)
    directory = shot_dir(shot_id)

    with chrome_slot():
        probed = probe_page(directory, shot, times)

    for sample in probed["samples"]:
        behind_subject(directory, shot, sample)

    return shot, directory, probed


def show(lines, kind):
    for line in lines[:MAX_LINES_PER_KIND]:
        print(f"{kind}: {line}")

    if len(lines) > MAX_LINES_PER_KIND:
        print(f"{kind}: and {len(lines) - MAX_LINES_PER_KIND} more like these")


def check(shot_id, expectations, at):
    """Checks a shot and prints its errors and warnings; returns whether it has no errors."""

    shot = load_shot(shot_id)
    directory = shot_dir(shot_id)
    colors, fonts = tokens()
    errors = [*contract(shot, directory), *token_problems(colors, fonts)]
    warnings = []
    samples = []

    if not errors:
        with chrome_slot():
            found_errors, found_warnings = hyperframes_findings(directory)

        errors += found_errors
        warnings += found_warnings
        _, _, probed = inspect(shot_id, sample_times(shot, expectations, at))
        samples = probed["samples"]
        errors += [f"The page raised: {error}" for error in probed["errors"]]

        if not probed["ready"]:
            errors.append("The page never became ready to seek: check that its timeline is built and registered without errors.")
        else:
            errors += shown_problems(shot, samples, colors, fonts) + cut_problems(samples) + expectation_problems(expectations, samples)

            if not any(sample["texts"] or sample["paints"] for sample in samples):
                warnings.append("Nothing but footage is on screen at any sampled time.")

    write_json(
        directory / "check.json",
        {
            "ok": not errors,
            "errors": errors,
            "warnings": warnings,
            "expectations": expectations,
            "samples": [
                {"time": sample["time"], "seen": [text["text"] for text in sample["texts"] if seen(text)]} for sample in samples
            ],
        },
    )

    show(errors, "error")
    show(warnings, "warning")
    print(f"check {shot_id}: {len(errors)} errors, {len(warnings)} warnings" + ("" if errors else " - ready to snap or render"))

    return not errors


def describe(text):
    notes = [f"{text['color']}", f"{text['font']} {text['size']}px", f"x {text['box'][0]}-{text['box'][2]} y {text['box'][1]}-{text['box'][3]}"]

    if text["opacity"] < SEEN_OPACITY:
        notes.append(f"opacity {text['opacity']:g}")

    if text["shown"] < SEEN_FRACTION:
        notes.append(f"{text['shown']:.0%} unclipped")

    if text["inFrame"] < IN_FRAME_FRACTION:
        notes.append(f"{text['inFrame']:.0%} in frame")

    if cut := text.get("cut"):
        notes.append(f"letters cut {cut['pixels']}px at the {cut['side']} by {cut['by']}")

    if "covered" in text:
        notes.append(f"behind the speaker, {text['covered']:.0%} covered")

    return f'  "{text["text"][:48]}" ({", ".join(notes)})'


def report(shot_id, at):
    """Prints what a shot's page shows at each time: every piece of text that is at all visible, and where."""

    shot = load_shot(shot_id)
    _, _, probed = inspect(shot_id, sample_times(shot, [], at))

    for error in probed["errors"]:
        print(f"error: the page raised: {error}")

    for sample in probed["samples"]:
        texts = [text for text in sample["texts"] if text["opacity"] > 0.05 and text["shown"] > 0.05]

        print(f"{sample['time']:g}s (base {shot['start'] + sample['time']:.2f}s): " + ("" if texts else "no text"))

        for text in texts[:24]:
            print(describe(text))

