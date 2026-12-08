"""Transcribes the speech in a video or audio file with faster-whisper, for the editing scripts.

The model is the one baked into the template for checking narration, loaded the same way, but the
language is detected rather than assumed, since a video sent for editing may not be in English.
"""

from faster_whisper import WhisperModel
from quality.transcribe import MODEL_DIR, MODEL_SIZE, decode_audio


def words(path):
    model = WhisperModel(
        MODEL_SIZE, device="cpu", compute_type="int8", download_root=MODEL_DIR, local_files_only=True
    )
    segments, _ = model.transcribe(decode_audio(path), word_timestamps=True, beam_size=5)

    return [
        {"word": word.word.strip(), "start": round(word.start, 3), "end": round(word.end, 3)}
        for segment in segments
        for word in segment.words
    ]
