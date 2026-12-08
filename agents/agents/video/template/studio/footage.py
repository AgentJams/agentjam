"""Reads the footage an edit starts from, and cuts it down to the base the shots are built on.

`ingest` normalizes the upload, finds its shots, words and faces with editing/analyze.py, or takes
them from the project it's about to be unpacked with, and starts matting the speaker in the background. `ingest_canvas` starts from a
blank, silent canvas instead. `cut` keeps only some spans of the source, re-timing the
words and faces to match, and `words` prints what is said and when. Until `cut` runs, the base is
the whole source.
"""

import re
import sys
import zipfile

import matte
from common import (
    ANALYSIS,
    BASE,
    BASE_INFO,
    EDIT,
    FPS,
    HOME,
    OUT,
    PACKED_ANALYSIS,
    PROJECT,
    SAMPLE_RATE,
    SHOTS,
    SOURCE,
    all_shots,
    base_info,
    fail,
    ffmpeg,
    on_frame,
    read_json,
    run,
    write_json,
)

MIN_KEEP_SECONDS = 0.2
JOIN_FADE_SECONDS = 0.012
CUT_CRF = 14
PHRASE_PAUSE_SECONDS = 0.35
PHRASE_WORDS = 10
SENTENCE_ENDS = (".", "?", "!")
EARLIER_ANALYSIS = EDIT / "earlier-analysis.json"
MAX_ANALYSIS_BYTES = 64 * 1024**2


def base_from(analysis, keep):
    """Re-times an analysis of the source to a base that keeps only the spans in `keep`."""

    offsets = []
    elapsed = 0.0

    for start, end in keep:
        offsets.append((start, end, elapsed))
        elapsed += end - start

    def moved(seconds):
        for start, end, offset in offsets:
            if start <= seconds < end:
                return round(offset + seconds - start, 3)

        return None

    words = [
        {"word": word["word"], "start": moved(word["start"]), "end": round(moved(word["start"]) + word["end"] - word["start"], 3)}
        for word in analysis["words"]
        if moved(word["start"]) is not None and moved((word["start"] + word["end"]) / 2) is not None
    ]
    faces = [{**face, "t": moved(face["t"])} for face in analysis["faces"] if moved(face["t"]) is not None]
    joins = [offset for _, _, offset in offsets[1:]]
    boundaries = sorted({moved(shot["start"]) for shot in analysis["shots"] if moved(shot["start"])} | set(joins))
    edges = [0.0, *boundaries, round(elapsed, 3)]

    return {
        "duration": round(elapsed, 3),
        "width": analysis["width"],
        "height": analysis["height"],
        "fps": FPS,
        "hasAudio": analysis["hasAudio"],
        "sourceDuration": analysis["durationSeconds"],
        "canvas": analysis.get("canvas", False),
        "keep": keep,
        "words": words,
        "faces": faces,
        "shots": [{"start": start, "end": end} for start, end in zip(edges, edges[1:]) if end > start],
    }


def use_whole_source(analysis):
    BASE.unlink(missing_ok=True)
    BASE.symlink_to(SOURCE.name)
    write_json(BASE_INFO, base_from(analysis, [[0.0, analysis["durationSeconds"]]]))


def packed_analysis(pack):
    """Copies the analysis a pack was made with to EARLIER_ANALYSIS, returning its path, or None when the pack has none."""

    if pack is None or not zipfile.is_zipfile(pack):
        return None

    with zipfile.ZipFile(pack) as archive:
        if PACKED_ANALYSIS not in archive.namelist() or archive.getinfo(PACKED_ANALYSIS).file_size > MAX_ANALYSIS_BYTES:
            return None

        EARLIER_ANALYSIS.write_bytes(archive.read(PACKED_ANALYSIS))

    return EARLIER_ANALYSIS


def make_directories():
    EDIT.mkdir(parents=True, exist_ok=True)

    for directory in (SHOTS, OUT, PROJECT / "media"):
        directory.mkdir(parents=True, exist_ok=True)


def ingest(upload, pack):
    """Normalizes an upload and analyzes it, reusing the analysis a pack of the same footage was made with.

    Matting the whole source starts in the background for a short new edit. A project unpacked onto
    the footage mattes only the shots it goes on to touch.
    """

    make_directories()

    earlier = packed_analysis(pack)
    note = run(
        [sys.executable, HOME / "editing/analyze.py", upload, SOURCE, ANALYSIS, *([earlier] if earlier else [])],
        cwd=HOME,
        env={"PYTHONPATH": str(HOME)},
    ).strip()

    analysis = read_json(ANALYSIS)

    use_whole_source(analysis)
    matte.start_worker(fill=pack is None and analysis["durationSeconds"] <= matte.BACKGROUND_SECONDS)

    print(
        f"Ingested {analysis['durationSeconds']:.1f}s of {analysis['width']}x{analysis['height']} footage at {FPS} fps: "
        f"{len(analysis['words'])} words, {len(analysis['shots'])} camera shots, "
        f"a face in {len(analysis['faces'])} of {max(1, round(analysis['durationSeconds'] * 5))} samples. {note}".strip()
    )


def parse_canvas(size):
    match = re.fullmatch(r"(\d+)x(\d+)", size)

    if not match or int(match.group(1)) % 2 or int(match.group(2)) % 2:
        fail(f'"{size}" isn\'t a canvas size. Write it as WIDTHxHEIGHT in even pixels, such as 1920x1080')

    return int(match.group(1)), int(match.group(2))


def ingest_canvas(size, seconds, pack):
    """Starts an edit from a blank, silent canvas instead of footage, every frame of which a shot builds.

    A pack made on a canvas keeps that canvas's size and length, so the project lays over it again.
    """

    make_directories()

    earlier = packed_analysis(pack)
    packed = read_json(earlier) if earlier else {}
    width, height = (packed["width"], packed["height"]) if packed.get("canvas") else parse_canvas(size)
    seconds = packed["durationSeconds"] if packed.get("canvas") else on_frame(seconds)

    if seconds <= 0:
        fail("A canvas runs for more than 0 seconds")

    ffmpeg(
        "-f", "lavfi", "-i", f"color=c=black:s={width}x{height}:r={FPS}:d={seconds}",
        "-f", "lavfi", "-i", f"anullsrc=r={SAMPLE_RATE}:cl=stereo",
        "-t", str(seconds), "-c:v", "libx264", "-preset", "veryfast", "-crf", str(CUT_CRF), "-g", str(FPS), "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", SOURCE,
    )

    analysis = {
        "durationSeconds": seconds,
        "width": width,
        "height": height,
        "hasAudio": False,
        "canvas": True,
        "shots": [{"start": 0.0, "end": seconds}],
        "words": [],
        "faces": [],
    }

    write_json(ANALYSIS, analysis)
    use_whole_source(analysis)
    print(
        f"Started a blank {width}x{height} canvas of {seconds:.1f}s at {FPS} fps. It has no footage, words or speaker, "
        "so every frame is a page a shot builds."
    )


def parse_keep(text, duration):
    spans = []

    for part in text.split(","):
        match = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*", part)

        if not match:
            fail(f'"{part}" isn\'t a span. Write spans of the source as START-END in seconds, such as 0-12.4,15.1-80')

        start, end = on_frame(float(match.group(1))), on_frame(min(float(match.group(2)), duration))

        if end - start < MIN_KEEP_SECONDS:
            fail(f"The span {part.strip()} is shorter than {MIN_KEEP_SECONDS}s")

        if spans and start < spans[-1][1]:
            fail(f"The span {part.strip()} starts before the one before it ends. List spans in order, without overlap")

        spans.append([start, end])

    return spans


def rebuild(keep):
    """Rebuilds the base from spans of the source, re-timing its words and faces to match."""

    analysis = read_json(ANALYSIS)
    pieces = []

    for index, (start, end) in enumerate(keep):
        fade_out = max(0.0, end - start - JOIN_FADE_SECONDS)

        pieces.append(f"[0:v]trim=start={start}:end={end},setpts=PTS-STARTPTS[v{index}]")
        pieces.append(
            f"[0:a]atrim=start={start}:end={end},asetpts=PTS-STARTPTS,"
            f"afade=t=in:d={JOIN_FADE_SECONDS},afade=t=out:st={fade_out:.3f}:d={JOIN_FADE_SECONDS}[a{index}]"
        )

    joined = "".join(f"[v{index}][a{index}]" for index in range(len(keep)))
    graph = ";".join([*pieces, f"{joined}concat=n={len(keep)}:v=1:a=1[v][a]"])
    cut_file = EDIT / "base-cut.mp4"

    ffmpeg(
        "-i", SOURCE, "-filter_complex", graph, "-map", "[v]", "-map", "[a]",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", str(CUT_CRF), "-g", str(FPS), "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", cut_file,
    )

    BASE.unlink(missing_ok=True)
    cut_file.rename(BASE)
    write_json(BASE_INFO, base_from(analysis, keep))


def cut(keep_text):
    """Rebuilds the base from the spans of the source to keep, written as "START-END,START-END"."""

    source_seconds = base_info()["sourceDuration"]
    keep = parse_keep(keep_text, source_seconds)

    rebuild(keep)

    info = base_info()
    stale = [shot["id"] for shot in all_shots()]

    print(f"The base now runs {info['duration']:.2f}s, from {len(keep)} spans of the {source_seconds:.2f}s source.")

    if stale:
        print(
            f"These shots were timed on the earlier base: {', '.join(stale)}. Move each onto its new span with "
            "`vid new <id> --start S --end E --keep-page`, which keeps its page, or start it over with --force."
        )


def uncut():
    use_whole_source(read_json(ANALYSIS))
    print(f"The base is the whole source again, {base_info()['duration']:.2f}s.")


def normalized(text):
    return re.sub(r"[^a-z0-9]+", "", text.lower())


def find_phrase(words, phrase):
    """Finds each place a phrase is said, as (first word index, last word index)."""

    wanted = [normalized(part) for part in phrase.split() if normalized(part)]
    spoken = [normalized(word["word"]) for word in words]

    return [
        (index, index + len(wanted) - 1)
        for index in range(len(spoken) - len(wanted) + 1)
        if spoken[index : index + len(wanted)] == wanted
    ]


def phrases(words):
    grouped = []

    for word in words:
        current = grouped[-1] if grouped else None
        breaks = (
            current is None
            or len(current) >= PHRASE_WORDS
            or word["start"] - current[-1]["end"] > PHRASE_PAUSE_SECONDS
            or current[-1]["word"].endswith(SENTENCE_ENDS)
        )

        if breaks:
            grouped.append([word])
        else:
            current.append(word)

    return grouped


def print_words(start, end, phrase):
    """Prints what is said in a span of the base, a phrase per line with each word's start, or only where a phrase is said."""

    info = base_info()
    end = info["duration"] if end is None else end
    words = [word for word in info["words"] if word["end"] > start and word["start"] < end]

    if phrase:
        found = find_phrase(words, phrase)

        if not found:
            fail(f'"{phrase}" isn\'t said between {start:.2f}s and {end:.2f}s. Run `vid words` to read what is')

        for first, last in found:
            timed = " ".join(f"{word['word']}@{word['start']:.2f}" for word in words[first : last + 1])
            print(f"{words[first]['start']:.2f}-{words[last]['end']:.2f}  {timed}")

        return

    for group in phrases(words):
        timed = " ".join(f"{word['word']}@{word['start']:.2f}" for word in group)
        print(f"{group[0]['start']:.2f}-{group[-1]['end']:.2f}  {timed}")
