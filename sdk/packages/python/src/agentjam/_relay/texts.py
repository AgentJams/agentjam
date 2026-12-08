from dataclasses import dataclass, field

from agentjam._artifacts import MAX_TEXT_ARTIFACT_BYTES
from agentjam._errors import AgentJamError
from agentjam._protocol import ArtifactEnvelope
from agentjam._relay.sessions import request_key

MEBIBYTE = 1024 * 1024

MAX_TASK_TEXT_BYTES = 4 * MAX_TEXT_ARTIFACT_BYTES

OVERSIZED_TEXT = (
    f"A task's text artifact can be at most {MAX_TEXT_ARTIFACT_BYTES // MEBIBYTE} MiB, and all its text "
    f"{MAX_TASK_TEXT_BYTES // MEBIBYTE} MiB. Send larger results as Files"
)


@dataclass
class TaskTexts:
    total: int = 0
    artifacts: dict[str, int] = field(default_factory=dict)
    """The bytes of text each artifact has delivered."""


class TextLedger:
    """Counts the bytes of text each task delivers, refusing what takes an artifact or a task past the network's caps."""

    def __init__(self) -> None:
        self._tasks: dict[str, TaskTexts] = {}

    def count(self, envelope: ArtifactEnvelope) -> None:
        """Counts a chunk of a task's artifact.

        Raises:
            AgentJamError: If the chunk takes its text artifact or its task's text past the caps.
        """
        if envelope.kind != "text":
            return

        key = request_key(envelope.to, envelope.task_id)
        texts = self._tasks.get(key, TaskTexts())
        size = len(envelope.chunk.encode())
        total = texts.total + size
        artifact = texts.artifacts.get(envelope.artifact_id, 0) + size
        if artifact > MAX_TEXT_ARTIFACT_BYTES or total > MAX_TASK_TEXT_BYTES:
            raise AgentJamError(OVERSIZED_TEXT)

        texts.total = total
        texts.artifacts[envelope.artifact_id] = artifact
        self._tasks[key] = texts

    def end(self, requester: str, id: str) -> None:
        self._tasks.pop(request_key(requester, id), None)
