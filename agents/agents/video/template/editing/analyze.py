"""Prepares a video sent for editing: normalizes it, finds its shots and transcribes its speech.

Usage: python editing/analyze.py <input> <normalized mp4> <analysis json> [earlier analysis json]

The input is normalized to constant-frame-rate H.264 at FPS, at most MAX_WIDTH pixels wide, with
48 kHz stereo AAC, adding silence when it has no audio, so the edit's filters can cut it frame
accurately. The analysis JSON is {"durationSeconds", "width", "height", "hasAudio",
"shots": [{"start", "end"}], "words": [{"word", "start", "end"}], "faces": [{"t", "x", "y", "w", "h"}]},
in seconds of the normalized video, with faces as perception.py finds them. An earlier analysis of
the same footage, such as one a project was packed with, supplies the shots, words and faces instead
of finding them again.
"""

import json
import subprocess
import sys

from perception import faces
from scenedetect import ContentDetector, detect
from speech import words

FPS = 30
MAX_WIDTH = 1920
SAMPLE_RATE = 48_000
CRF = 18
SAME_LENGTH_SECONDS = 0.05


def has_audio(path):
    output = subprocess.check_output(
        ["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", path]
    )

    return bool(output.strip())


def probe(path):
    output = subprocess.check_output(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height:format=duration", "-of", "json", path,
        ]
    )
    info = json.loads(output)
    stream = info["streams"][0]

    return int(stream["width"]), int(stream["height"]), float(info["format"]["duration"])


def normalize(source, destination, audio):
    silence = [] if audio else ["-f", "lavfi", "-i", f"anullsrc=r={SAMPLE_RATE}:cl=stereo"]

    subprocess.run(
        [
            "ffmpeg", "-loglevel", "error", "-y", "-i", source, *silence,
            "-map", "0:v:0", "-map", "0:a:0" if audio else "1:a:0",
            "-vf", f"scale=w='min({MAX_WIDTH},iw)':h=-2:flags=lanczos,fps={FPS},format=yuv420p,setsar=1",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", str(CRF),
            "-c:a", "aac", "-b:a", "192k", "-ar", str(SAMPLE_RATE), "-ac", "2",
            "-shortest", "-movflags", "+faststart", destination,
        ],
        check=True,
    )


def shots(path, duration):
    found = [
        {"start": round(start.seconds, 3), "end": round(end.seconds, 3)}
        for start, end in detect(path, ContentDetector())
    ]

    return found or [{"start": 0.0, "end": round(duration, 3)}]


def entries(value, fields):
    """Says whether a value is a list of objects that each hold every field in `fields`: "word" as text, the rest as numbers."""

    def valid(entry):
        return isinstance(entry, dict) and all(
            isinstance(entry.get(field), str) if field == "word" else isinstance(entry.get(field), (int, float))
            for field in fields
        )

    return isinstance(value, list) and all(valid(entry) for entry in value)


def earlier(path, footage):
    """Reads an earlier analysis of this footage, or None when there's none or it was made of other footage."""

    try:
        with open(path) as found:
            known = json.load(found)
    except (OSError, ValueError):
        return None

    if not isinstance(known, dict):
        return None

    length = known.get("durationSeconds")
    same_frame = all(known.get(key) == footage[key] for key in ("width", "height", "hasAudio"))
    same_length = isinstance(length, (int, float)) and abs(length - footage["durationSeconds"]) <= SAME_LENGTH_SECONDS
    whole = (
        entries(known.get("shots"), ["start", "end"])
        and entries(known.get("words"), ["word", "start", "end"])
        and entries(known.get("faces"), ["t", "x", "y", "w", "h"])
    )

    return {key: known[key] for key in ("shots", "words", "faces")} if same_frame and same_length and whole else None


if __name__ == "__main__":
    source_path, normalized_path, analysis_path = sys.argv[1:4]
    earlier_path = sys.argv[4] if len(sys.argv) > 4 else None
    source_has_audio = has_audio(source_path)

    normalize(source_path, normalized_path, source_has_audio)
    width, height, duration = probe(normalized_path)

    footage = {"durationSeconds": round(duration, 3), "width": width, "height": height, "hasAudio": source_has_audio}
    known = earlier(earlier_path, footage) if earlier_path else None
    analysis = {
        **footage,
        **(
            known
            or {
                "shots": shots(normalized_path, duration),
                "words": words(normalized_path) if source_has_audio else [],
                "faces": faces(normalized_path),
            }
        ),
    }

    with open(analysis_path, "w") as output:
        json.dump(analysis, output)

    if known:
        print("Its words, faces and camera shots came from the earlier analysis of this footage.")
