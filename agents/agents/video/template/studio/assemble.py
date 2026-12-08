"""Joins the base and the rendered shots into the finished video, and measures it.

`assemble` plays the base, replaces each full shot's span with its render, lays the overlay shots'
transparent renders on top, mixes any extra audio the timeline lists under the base's own, and
masters the loudness. The result is exactly as long as the base, so speech never drifts. It records
what the video was made from in out/assembly.json, so a later look can tell which shots have changed.

project/timeline.json is optional: {"audio": [{"file": "media/bed.wav", "at": 0, "gain": -18}]},
with files relative to the project, `at` in seconds of the base and `gain` in dB.
"""

import hashlib
import json
import re
import sys
import time

from common import (
    BASE,
    FPS,
    HOME,
    OUT,
    PROJECT,
    SHOTS,
    TIMELINE,
    all_shots,
    base_info,
    fail,
    ffmpeg,
    has_audio,
    probe,
    read_json,
    relative,
    run,
    write_json,
)
from shot import render_state, signature

# INVARIANT: these match TARGET_LOUDNESS_LUFS and TRUE_PEAK_DBTP in src/sandbox/constants.ts.
TARGET_LUFS = -14
TRUE_PEAK_DBTP = -1.5

FINAL_CRF = 17
DRAFT_CRF = 26
LOUDNESS_TOLERANCE_LU = 1.5
MAX_STILL_SECONDS = 12
FINAL = OUT / "final.mp4"
DRAFT = OUT / "draft.mp4"
UNIFORM = f"fps={FPS},format=yuv420p,setsar=1"


def ready_shots(draft, skip_unrendered):
    """Returns the shots to assemble: those with a render that matches their page, refusing or leaving out the rest."""

    shots = all_shots()
    accepted = {"rendered", "draft"} if draft else {"rendered"}
    waiting = [shot for shot in shots if render_state(shot) not in accepted]
    listed = ", ".join(f"{shot['id']} ({render_state(shot)})" for shot in waiting)

    if waiting and not skip_unrendered:
        how = "`vid render <id>`" if not draft else "`vid render <id> --draft`"
        fail(f"These shots have no current render: {listed}. Render each with {how}, or remove its folder")

    if waiting:
        print(f"Left out, for having no current render: {listed}")

    return [shot for shot in shots if shot not in waiting]


def video_graph(shots, total_frames):
    """Builds the filters that splice full shots into the base and lay overlays on top, and their inputs."""

    full = [shot for shot in shots if shot["layer"] == "full"]
    overlays = [shot for shot in shots if shot["layer"] == "overlay"]
    inputs = ["-i", BASE]
    pieces, steps, gaps = [], [], []
    cursor = 0

    for shot in full:
        first = int(round(shot["start"] * FPS))

        if first > cursor:
            gaps.append((cursor, first))
            pieces.append(f"gap{len(gaps)}")

        inputs += ["-i", SHOTS / shot["id"] / "render.mp4"]
        index = inputs.count("-i") - 1
        steps.append(
            f"[{index}:v]{UNIFORM},tpad=stop_mode=clone:stop=2,trim=end_frame={shot['frames']},setpts=PTS-STARTPTS[full{index}]"
        )
        pieces.append(f"full{index}")
        cursor = first + shot["frames"]

    if cursor < total_frames:
        gaps.append((cursor, total_frames))
        pieces.append(f"gap{len(gaps)}")

    if gaps:
        steps.append(f"[0:v]{UNIFORM},split={len(gaps)}" + "".join(f"[base{number}]" for number in range(1, len(gaps) + 1)))

    for number, (first, last) in enumerate(gaps, start=1):
        steps.append(f"[base{number}]trim=start_frame={first}:end_frame={last},setpts=PTS-STARTPTS[gap{number}]")

    steps.append("".join(f"[{piece}]" for piece in pieces) + f"concat=n={len(pieces)}:v=1:a=0[joined]")
    current = "joined"

    for shot in overlays:
        inputs += ["-c:v", "libvpx-vp9", "-i", SHOTS / shot["id"] / "render.webm"]
        index = inputs.count("-i") - 1
        steps += [
            f"[{index}:v]fps={FPS},setpts=PTS-STARTPTS+{shot['start']}/TB[layer{index}]",
            f"[{current}][layer{index}]overlay=format=auto:eof_action=pass[over{index}]",
        ]
        current = f"over{index}"

    return inputs, steps, current


def extra_audio():
    return read_json(TIMELINE).get("audio", []) if TIMELINE.exists() else []


def audio_graph(inputs):
    """Adds the timeline's extra audio to the inputs, and builds the filters mixing it under the base's own."""

    extras = extra_audio()
    steps, mixed = [], ["0:a"]

    for extra in extras:
        path = PROJECT / extra["file"]

        if not path.exists() or not has_audio(path):
            fail(f"timeline.json lists {extra['file']}, which isn't an audio file in the project")

        inputs += ["-i", path]
        index = inputs.count("-i") - 1
        delay = int(round(float(extra.get("at", 0)) * 1000))
        steps.append(
            f"[{index}:a]aresample=48000,aformat=channel_layouts=stereo,adelay={delay}:all=1,volume={float(extra.get('gain', 0))}dB[extra{index}]"
        )
        mixed.append(f"extra{index}")

    if len(mixed) == 1:
        return steps, "0:a"

    steps.append("".join(f"[{name}]" for name in mixed) + f"amix=inputs={len(mixed)}:normalize=0:duration=first[mixed]")

    return steps, "[mixed]"


def assemble(draft, skip_unrendered):
    """Writes out/final.mp4, or out/draft.mp4 for a quick look, from the base and the shots' renders."""

    info = base_info()
    shots = ready_shots(draft, skip_unrendered)
    total_frames = int(round(info["duration"] * FPS))
    started = time.monotonic()
    inputs, steps, video = video_graph(shots, total_frames)
    audio_steps, audio = audio_graph(inputs)
    joined = OUT / "joined.mp4"
    output = DRAFT if draft else FINAL
    encode = ["-preset", "veryfast", "-crf", str(DRAFT_CRF)] if draft else ["-preset", "medium", "-crf", str(FINAL_CRF)]

    OUT.mkdir(parents=True, exist_ok=True)
    ffmpeg(
        *inputs, "-filter_complex", ";".join([*steps, *audio_steps]), "-map", f"[{video}]", "-map", audio,
        "-frames:v", str(total_frames), "-c:v", "libx264", *encode, "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", joined,
    )

    if draft:
        joined.replace(output)
    else:
        run([sys.executable, HOME / "quality/master_audio.py", joined, output, TARGET_LUFS, TRUE_PEAK_DBTP], cwd=HOME)
        joined.unlink()

    write_json(
        OUT / "assembly.json",
        {
            "draft": draft,
            "seconds": round(time.monotonic() - started, 1),
            "shots": [
                {"id": shot["id"], "start": shot["start"], "end": shot["end"], "layer": shot["layer"], "signature": signature(shot)}
                for shot in shots
            ],
            "audio": [extra["file"] for extra in extra_audio()],
            "footage": hashlib.sha1(json.dumps([info["keep"], extra_audio()], sort_keys=True).encode()).hexdigest(),
        },
    )
    print(f"Assembled {relative(output)}: {probe(output)['duration']:.2f}s from {len(shots)} shots in {time.monotonic() - started:.0f}s.")


def composite(video, layer, at, output):
    """Lays a transparent layer over a video from a time on, keeping the video's audio."""

    decoder = ["-c:v", "libvpx-vp9"] if str(layer).endswith(".webm") else []

    ffmpeg(
        "-i", video, *decoder, "-i", layer,
        "-filter_complex", f"[1:v]setpts=PTS-STARTPTS+{at}/TB[layer];[0:v][layer]overlay=format=auto:eof_action=pass[out]",
        "-map", "[out]", "-map", "0:a?", "-c:v", "libx264", "-preset", "veryfast", "-crf", str(FINAL_CRF),
        "-pix_fmt", "yuv420p", "-c:a", "copy", output,
    )
    print(f"Wrote {output}")


def timestamp(seconds):
    whole = int(seconds)

    return f"{whole // 3600:02d}:{whole % 3600 // 60:02d}:{whole % 60:02d},{int(round((seconds - whole) * 1000)):03d}"


def captions(max_words, max_seconds):
    """Writes out/captions.srt from what is said in the base, in cues that break at pauses and sentence ends."""

    cues = []

    for word in base_info()["words"]:
        current = cues[-1] if cues else None
        closes_sentence = current is not None and len(current) < max_words + 2 and re.search(r"[.?!]$", word["word"])
        starts_new = (
            current is None
            or (len(current) >= max_words and not closes_sentence)
            or word["end"] - current[0]["start"] > max_seconds + 1
            or word["start"] - current[-1]["end"] > 0.6
            or re.search(r"[.?!]$", current[-1]["word"])
        )

        if starts_new:
            cues.append([word])
        else:
            current.append(word)

    blocks = [
        f"{number}\n{timestamp(cue[0]['start'])} --> {timestamp(cue[-1]['end'])}\n{' '.join(word['word'] for word in cue)}\n"
        for number, cue in enumerate(cues, start=1)
    ]

    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "captions.srt").write_text("\n".join(blocks))
    print(f"Wrote out/captions.srt with {len(cues)} cues.")


def gate(video):
    """Measures a finished video and prints what a viewer would notice: length, blank or frozen stretches, loudness."""

    info = base_info()
    path = video or FINAL

    if not path.exists():
        fail(f"There is no {relative(path)} yet: run `vid assemble` first")

    boundaries = OUT / "boundaries.json"
    report = OUT / "gate.json"

    write_json(boundaries, sorted({shot["start"] for shot in all_shots()} | {shot["end"] for shot in all_shots()}))
    run([sys.executable, HOME / "quality/film_gate.py", path, boundaries, report], cwd=HOME / "quality")

    metrics = read_json(report)
    loudness = metrics["loudness"]["integratedLufs"]
    problems = []

    if abs(metrics["durationSeconds"] - info["duration"]) > 0.1:
        problems.append(f"It runs {metrics['durationSeconds']}s but the base runs {info['duration']}s, so speech would drift.")

    for start, end in metrics["blankRuns"]:
        problems.append(f"The picture is blank from {start}s to {end}s.")

    if metrics["longestStillSeconds"] > MAX_STILL_SECONDS:
        problems.append(f"Nothing moves for {metrics['longestStillSeconds']}s at a stretch, which reads as frozen.")

    if loudness is None or abs(loudness - TARGET_LUFS) > LOUDNESS_TOLERANCE_LU:
        problems.append(f"Its loudness is {loudness if loudness is not None else 'silent'} LUFS, off the {TARGET_LUFS} LUFS target.")

    write_json(report, {**metrics, "problems": problems})

    for problem in problems:
        print(f"error: {problem}")

    print(
        f"gate {relative(path)}: {metrics['durationSeconds']}s, {loudness} LUFS, longest still {metrics['longestStillSeconds']}s, "
        f"{len(problems)} problems"
    )

    return not problems
