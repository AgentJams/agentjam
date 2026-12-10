"""Joins the base and the rendered shots into the finished video, and measures it.

`assemble` plays the base, replaces each full shot's span with its render, lays the overlay shots'
transparent renders on top, mixes any extra audio the timeline lists under the base's own, and
masters the loudness. The result is exactly as long as the base, so speech never drifts. When
clips.json lists clips, it also cuts each of them from the result (see clips.py), and they are what
is delivered. It records what the video was made from in out/assembly.json, so a later look can tell
which shots have changed.

project/timeline.json is optional: {"audio": [{"file": "media/bed.wav", "at": 0, "gain": -18}]},
with files relative to the project, `at` in seconds of the base and `gain` in dB.
"""

import hashlib
import json
import math
import re
import shutil
import sys
import time

import clips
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
    timestamp,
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
ASSEMBLY = OUT / "assembly.json"
REPORT = OUT / "gate.json"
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


def master(joined, output):
    run([sys.executable, HOME / "quality/master_audio.py", joined, output, TARGET_LUFS, TRUE_PEAK_DBTP], cwd=HOME)
    joined.unlink()


def cut_clips(plan, placed, joined, info, encode):
    """Cuts each clip from the joined video, masters its sound and times its captions, returning what is recorded of it."""

    made = []

    for clip in plan:
        cut, tracked = clips.cut(clip, joined, placed[clip["name"]], info, encode)
        mastered = cut.with_suffix(".mastered.mp4")
        master(cut, mastered)
        clips.fit(clip, mastered)
        clips.write_captions(clip)
        made.append({**clip, "tracked": tracked})
        print(f"Cut {clips.describe(clip, tracked, info)}.")

    return made


def shot_record(shot):
    record = {"id": shot["id"], "start": shot["start"], "end": shot["end"], "layer": shot["layer"], "signature": signature(shot)}

    return {**record, "clip": shot["clip"]} if shot.get("clip") else record


def footage_hash(info, plan):
    """Hashes the cut, the sound over it and the clips, which every verdict on the video depends on."""

    made_from = [info["keep"], extra_audio(), *([clips.identity(plan)] if plan else [])]

    return hashlib.sha1(json.dumps(made_from, sort_keys=True).encode()).hexdigest()


def assemble(draft, skip_unrendered):
    """Writes out/final.mp4 and the clips clips.json lists, or out/draft.mp4 alone for a quick look, from the base and the shots' renders."""

    info = base_info()
    plan = clips.load(info)
    master_shots, placed = clips.place_shots(ready_shots(draft, skip_unrendered), plan, skip_unrendered)
    kept = [*master_shots, *(shot for clip in plan for shot in placed[clip["name"]])]
    total_frames = int(round(info["duration"] * FPS))
    started = time.monotonic()
    inputs, steps, video = video_graph(master_shots, total_frames)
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
        made = []
    else:
        shutil.rmtree(clips.CLIPS_DIR, ignore_errors=True)
        made = cut_clips(plan, placed, joined, info, encode)
        master(joined, output)

    write_json(
        ASSEMBLY,
        {
            "draft": draft,
            "seconds": round(time.monotonic() - started, 1),
            "shots": [shot_record(shot) for shot in sorted(kept, key=lambda shot: (shot["start"], shot["id"]))],
            "audio": [extra["file"] for extra in extra_audio()],
            "footage": footage_hash(info, plan),
            "clips": made,
        },
    )
    print(f"Assembled {relative(output)}: {probe(output)['duration']:.2f}s from {len(kept)} shots in {time.monotonic() - started:.0f}s.")

    if draft and plan:
        planned = "; ".join(clips.describe(clip, clips.crop_path(clip, info)[1], info) for clip in plan)
        print(f"Only a full `vid assemble` cuts the clips: {planned}.")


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


def measure(video, boundaries):
    """Runs the film gate over a video, which measures its length, motion, blank stretches and loudness."""

    write_json(OUT / "boundaries.json", boundaries)
    run([sys.executable, HOME / "quality/film_gate.py", video, OUT / "boundaries.json", REPORT], cwd=HOME / "quality")

    return read_json(REPORT)


def length_problems(metrics, seconds, span):
    if abs(metrics["durationSeconds"] - seconds) > 0.1:
        return [f"It runs {metrics['durationSeconds']}s but {span} runs {seconds}s, so speech would drift."]

    return []


def look_problems(metrics):
    """What a viewer would notice of a measured video besides its length: blank or frozen stretches, and loudness off target."""

    loudness = metrics["loudness"]["integratedLufs"]
    problems = [f"The picture is blank from {start}s to {end}s." for start, end in metrics["blankRuns"]]

    if metrics["longestStillSeconds"] > MAX_STILL_SECONDS:
        problems.append(f"Nothing moves for {metrics['longestStillSeconds']}s at a stretch, which reads as frozen.")

    if loudness is None or abs(loudness - TARGET_LUFS) > LOUDNESS_TOLERANCE_LU:
        problems.append(f"Its loudness is {loudness if loudness is not None else 'silent'} LUFS, off the {TARGET_LUFS} LUFS target.")

    return problems


def edges(shots, start=0.0, end=math.inf):
    """The times shots start and end within a span, in seconds from its start, where a cut is expected."""

    return sorted({round(edge - start, 4) for shot in shots for edge in (shot["start"], shot["end"]) if start <= edge <= end})


def summary(name, metrics, problems):
    return (
        f"gate {name}: {metrics['durationSeconds']}s, {metrics['loudness']['integratedLufs']} LUFS, "
        f"longest still {metrics['longestStillSeconds']}s, {len(problems)} problems"
    )


def gate(video):
    """Measures a finished video and prints what a viewer would notice: length, blank or frozen stretches, loudness.

    With clips, which are what is delivered, the finished video is held only to its length, and each
    clip to everything, each of its problems led by its name.
    """

    info = base_info()
    path = video or FINAL

    if not path.exists():
        fail(f"There is no {relative(path)} yet: run `vid assemble` first")

    made = [] if video or not ASSEMBLY.exists() else read_json(ASSEMBLY).get("clips", [])
    shots = all_shots()
    metrics = measure(path, edges([shot for shot in shots if not shot.get("clip")]))
    problems = length_problems(metrics, info["duration"], "the base") + ([] if made else look_problems(metrics))
    lines = [summary(relative(path), metrics, problems)]
    measured = []

    for clip in made:
        clip_path = clips.video_file(clip)

        if not clip_path.exists():
            fail(f"There is no {relative(clip_path)} yet: run `vid assemble` first")

        under = [shot for shot in shots if shot.get("clip") in (None, clip["name"])]
        clip_metrics = measure(clip_path, edges(under, clip["start"], clip["end"]))
        clip_problems = length_problems(clip_metrics, round(clip["end"] - clip["start"], 4), "its span of the base") + look_problems(clip_metrics)
        problems += [f"Clip {clip['name']}: {problem}" for problem in clip_problems]
        measured.append({"name": clip["name"], **clip_metrics})
        lines.append(summary(f"clip {clip['name']}", clip_metrics, clip_problems))

    write_json(REPORT, {**metrics, "clips": measured, "problems": problems})

    for problem in problems:
        print(f"error: {problem}")

    print("\n".join(lines))

    return not problems
