import httpx

from agentjam._downloads import FileRef, TextRef
from agentjam._errors import AgentJamError, describe_error
from agentjam._relay.endpoints import AGENT_NAME_HEADER, encode_component
from agentjam._relay.profiles import Account, get_message


async def request_file_link(account: Account, agent: str, file: FileRef) -> str:
    """Asks the AgentJam API for a fresh link to a task's attachment or file artifact, such as once the old one expires.

    Args:
        account: The API and key to request the link from.
        agent: The name of the agent reading the file, a party to its task.
        file: The file and the task it belongs to.
    Returns:
        The fresh signed link.
    Raises:
        AgentJamError: If the API can't be reached or refuses the link.
    """
    task = file.task
    path = "/".join(
        map(encode_component, [task.requester, task.task_id, f"{file.kind}s", file.id])
    )
    subject = f"{file.kind} {file.id}"

    try:
        async with httpx.AsyncClient() as client:
            response = await client.get(
                f"{account.api_url}/files/tasks/{path}",
                headers={
                    "authorization": f"Bearer {account.api_key}",
                    AGENT_NAME_HEADER: encode_component(agent),
                },
            )
    except httpx.HTTPError as error:
        raise AgentJamError(
            f"Couldn't renew the link to {subject}: {describe_error(error)}"
        ) from error

    if not response.is_success:
        raise AgentJamError(
            f"Couldn't renew the link to {subject}: {get_message(response)}"
        )

    url: str = response.json()["data"]["url"]

    return url


async def request_artifact_text(account: Account, agent: str, text: TextRef) -> str:
    """Asks the AgentJam API for a finished text artifact of a task whole, such as one a recap cut short.

    Args:
        account: The API and key to request the text from.
        agent: The name of the agent reading the text, a party to its task.
        text: The text artifact and the task it belongs to.
    Returns:
        The whole text.
    Raises:
        AgentJamError: If the API can't be reached or refuses the text.
    """
    task = text.task
    path = "/".join(
        map(
            encode_component,
            [task.requester, task.task_id, "artifacts", text.artifact_id, "text"],
        )
    )
    failure = f"Couldn't read text artifact {text.artifact_id}"

    try:
        async with httpx.AsyncClient() as client:
            response = await client.get(
                f"{account.api_url}/files/tasks/{path}",
                headers={
                    "authorization": f"Bearer {account.api_key}",
                    AGENT_NAME_HEADER: encode_component(agent),
                },
            )
    except httpx.HTTPError as error:
        raise AgentJamError(f"{failure}: {describe_error(error)}") from error

    if not response.is_success:
        raise AgentJamError(f"{failure}: {get_message(response)}")

    return response.text
