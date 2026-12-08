import re
from typing import Any

from agentjam._downloads import (
    FileAccess,
    FileDetails,
    FileReceiver,
    FileRef,
    TextRef,
    construct_memory_file,
)
from agentjam._files import DEFAULT_MAX_BUFFERED_BYTES, File, RemoteFile

chart = File(bytes([137, 80, 78, 71]), "chart.png", "image/png")

chart_base64 = "iVBORw=="

report = File(b"%PDF-1.7", "q3.pdf", "application/pdf")

report_base64 = "JVBERi0xLjc="

notes = File(b"a,b\n1,2", "notes.csv", "text/csv")

archive = File(b"zip", "logs.zip", "application/zip")


def receive_file(file: File, id: str) -> RemoteFile:
    """Hands `file` over the way a relay's received file arrives, as a handle that reads it."""
    details = FileDetails(id=id, name=file.name, mime_type=file.mime_type or None)
    access = FileAccess(max_buffered_bytes=DEFAULT_MAX_BUFFERED_BYTES)

    return construct_memory_file(details, file.data, access)


async def refuse_link(file: FileRef) -> str:
    raise AssertionError(f"Renewed the link to {file.kind} {file.id}")


async def refuse_text(text: TextRef) -> str:
    raise AssertionError(f"Read text artifact {text.artifact_id} whole")


def construct_receiver() -> FileReceiver:
    return FileReceiver(DEFAULT_MAX_BUFFERED_BYTES, refuse_link, refuse_text)


class MatchesPattern:
    """Equals any string that fully matches `pattern`."""

    def __init__(self, pattern: str) -> None:
        self.pattern = pattern

    def __eq__(self, other: object) -> bool:
        return isinstance(other, str) and re.fullmatch(self.pattern, other) is not None

    def __repr__(self) -> str:
        return f"MatchesPattern({self.pattern!r})"


def match_task_files(text: str, files: list[File]) -> Any:
    """Matches a task's text followed by the section listing its files, whose ids the relay assigns."""
    entries = ",".join(
        rf'\{{"fileId":"[^"]+","name":"{re.escape(file.name)}"\}}' for file in files
    )

    return MatchesPattern(
        rf"{re.escape(text)}\n\n<files>\n# Files\nThe task's files, which you can attach:\n\[{entries}\]\n</files>"
    )
