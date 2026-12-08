from dataclasses import dataclass, field

from agentjam._protocol import ArtifactEnvelope, DeliveredEnvelope
from agentjam._relay.sessions import request_key


@dataclass
class TaskRevisions:
    counts: dict[str, int] = field(default_factory=dict)
    """How many deliveries each key has started."""
    revisions: dict[str, int] = field(default_factory=dict)
    """The revision of each keyed artifact that has started."""


class RevisionLedger:
    """Numbers the revisions of keyed artifacts routed through a `MemoryRelay`.

    Revisions count per key within each task in the order their first chunks arrive, and each chunk is stamped
    with its artifact's revision.
    """

    def __init__(self) -> None:
        self._tasks: dict[str, TaskRevisions] = {}

    def revise(self, envelope: DeliveredEnvelope) -> DeliveredEnvelope:
        if not isinstance(envelope, ArtifactEnvelope) or envelope.key is None:
            return envelope

        task = self._find_task(envelope.to, envelope.task_id)
        revision = task.revisions.get(envelope.artifact_id)
        if revision is None:
            revision = task.counts.get(envelope.key, 0) + 1
            task.counts[envelope.key] = revision
            task.revisions[envelope.artifact_id] = revision

        return envelope.model_copy(update={"revision": revision})

    def end(self, requester: str, id: str) -> None:
        """Forgets a task's revisions, so a restarted attempt numbers its own from 1."""
        self._tasks.pop(request_key(requester, id), None)

    def _find_task(self, requester: str, id: str) -> TaskRevisions:
        return self._tasks.setdefault(request_key(requester, id), TaskRevisions())
