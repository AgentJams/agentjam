from datetime import datetime
from functools import partial

from agentjam._downloads import (
    FileDetails,
    FileKind,
    FileReceiver,
    construct_linked_file,
    construct_unavailable_file,
)
from agentjam._files import RemoteFile
from agentjam._protocol import (
    AttachmentRef,
    RecappedArtifactRef,
    TaskRecapRef,
    TaskRef,
)
from agentjam._types import RecappedArtifact, RecappedText, TaskRecap


def construct_file(
    id: str,
    ref: AttachmentRef | RecappedArtifactRef,
    kind: FileKind,
    receiver: FileReceiver,
    origin: TaskRef,
) -> RemoteFile:
    name = ref.name if ref.name is not None else id
    details = FileDetails(
        id=id,
        name=name,
        mime_type=ref.mime_type,
        size=ref.size,
        key=ref.key if isinstance(ref, RecappedArtifactRef) else None,
    )
    access = receiver.access_file(origin, kind, id)
    if not ref.url:
        reason = f"The relay kept no copy of file {name} to download"

        return construct_unavailable_file(details, reason, access)

    return construct_linked_file(details, ref.url, access)


def recap_artifact(
    ref: RecappedArtifactRef, receiver: FileReceiver, origin: TaskRef
) -> RecappedArtifact:
    if ref.kind == "file":
        return construct_file(ref.artifact_id, ref, "artifact", receiver, origin)

    read_whole = partial(receiver.read_text, origin, ref.artifact_id)

    return RecappedText(
        id=ref.artifact_id,
        text=ref.text or "",
        length=ref.length,
        truncated=bool(ref.truncated),
        name=ref.name,
        mime_type=ref.mime_type,
        key=ref.key,
        read_whole=read_whole if ref.truncated else None,
    )


def list_recapped_files(recap: TaskRecap | None) -> list[RemoteFile]:
    """Returns the file artifacts of a recapped task, newest first, or none without a recap."""
    if recap is None:
        return []

    return [
        artifact for artifact in recap.artifacts if isinstance(artifact, RemoteFile)
    ]


def find_recapped_file(recap: TaskRecap | None, name: str) -> RemoteFile | None:
    """Finds a file an earlier task produced by its name, such as the bundle a follow-up builds on.

    Args:
        recap: The earlier task's recap, such as `proposal.previous`.
        name: The file's name.

    Returns:
        The recap's first file artifact with that name, or `None` when there's none or no recap.
    """
    return next(
        (file for file in list_recapped_files(recap) if file.name == name), None
    )


def recap_from_wire(recap: TaskRecapRef, receiver: FileReceiver) -> TaskRecap:
    """Turns a relay's recap of a task into the one agents read, whose files download only once read."""
    origin = TaskRef(requester=recap.requester, task_id=recap.task_id)

    return TaskRecap(
        id=recap.task_id,
        requester=recap.requester,
        text=recap.text,
        skill=recap.skill,
        input=recap.input,
        attachments=[
            construct_file(ref.attachment_id, ref, "attachment", receiver, origin)
            for ref in recap.attachments or []
        ],
        status=recap.status,
        error=recap.error,
        updates=recap.updates,
        artifacts=[recap_artifact(ref, receiver, origin) for ref in recap.artifacts],
        history=recap.history,
        omitted=recap.omitted,
        follow_up=recap.follow_up,
        created_at=datetime.fromisoformat(recap.created_at),
        ended_at=datetime.fromisoformat(recap.ended_at)
        if recap.ended_at is not None
        else None,
    )
