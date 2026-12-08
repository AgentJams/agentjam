"""Normalizes a video's loudness with ffmpeg's two-pass loudnorm, copying its video stream as is.

Usage: python quality/master_audio.py <input> <output> <target LUFS> <true peak dBTP>
"""

import json
import subprocess
import sys

LOUDNESS_RANGE = 11
SAMPLE_RATE = 48_000


def measure(path, target, peak):
    output = subprocess.run(
        [
            "ffmpeg", "-nostats", "-i", path, "-vn",
            "-af", f"loudnorm=I={target}:TP={peak}:LRA={LOUDNESS_RANGE}:print_format=json",
            "-f", "null", "-",
        ],
        capture_output=True,
        text=True,
        check=True,
    ).stderr

    return json.loads(output[output.rindex("{") : output.rindex("}") + 1])


def master(source, destination, target, peak):
    stats = measure(source, target, peak)
    loudnorm = (
        f"loudnorm=I={target}:TP={peak}:LRA={LOUDNESS_RANGE}:linear=true"
        f":measured_I={stats['input_i']}:measured_TP={stats['input_tp']}"
        f":measured_LRA={stats['input_lra']}:measured_thresh={stats['input_thresh']}"
        f":offset={stats['target_offset']}"
    )

    subprocess.run(
        [
            "ffmpeg", "-loglevel", "error", "-y", "-i", source,
            "-c:v", "copy", "-af", loudnorm, "-ar", str(SAMPLE_RATE), "-c:a", "aac", "-b:a", "192k",
            "-movflags", "+faststart", destination,
        ],
        check=True,
    )


if __name__ == "__main__":
    source_path, destination_path, target_lufs, true_peak = sys.argv[1:5]
    master(source_path, destination_path, float(target_lufs), float(true_peak))
