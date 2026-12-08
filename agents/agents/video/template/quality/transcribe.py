"""Transcribes every narration clip with faster-whisper, recording when each word is spoken.

Usage: python quality/transcribe.py [beat id ...]

Reads narration/manifest.json and updates narration/words.json with each clip's words, as
{"<beat id>": [{"word": str, "start": seconds, "end": seconds}, ...]}. With beat ids, only those
clips are transcribed again. The model is baked into the template, since the sandbox is offline.
"""

import json
import subprocess
import sys
from pathlib import Path

import numpy as np
from faster_whisper import WhisperModel

NARRATION_DIR = Path("narration")
SAMPLE_RATE = 16_000

# INVARIANT: matches WHISPER_MODEL_DIR and WHISPER_MODEL_SIZE in src/sandbox/constants.ts, which the
# template bakes the model into.
MODEL_DIR = "/opt/whisper"
MODEL_SIZE = "small"


def decode_audio(path):
    raw = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-i", str(path), "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "f32le", "-"]
    )

    return np.frombuffer(raw, np.float32)


def transcribe(model, path):
    # WARNING: faster-whisper's own decoder breaks with some PyAV releases, so the audio is decoded
    # with ffmpeg instead.
    audio = decode_audio(path)
    segments, _ = model.transcribe(audio, language="en", word_timestamps=True, beam_size=5)

    return [
        {"word": word.word.strip(), "start": round(word.start, 3), "end": round(word.end, 3)}
        for segment in segments
        for word in segment.words
    ]


if __name__ == "__main__":
    manifest = json.loads((NARRATION_DIR / "manifest.json").read_text())
    words_file = NARRATION_DIR / "words.json"
    words = json.loads(words_file.read_text()) if words_file.exists() else {}
    beat_ids = sys.argv[1:] or list(manifest)

    whisper = WhisperModel(
        MODEL_SIZE, device="cpu", compute_type="int8", download_root=MODEL_DIR, local_files_only=True
    )

    for beat_id in beat_ids:
        words[beat_id] = transcribe(whisper, NARRATION_DIR / manifest[beat_id]["file"])

    words_file.write_text(json.dumps(words))
