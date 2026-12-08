from collections.abc import Sequence
from typing import Protocol, runtime_checkable

import httpx

from agentjam._connections import CredentialSource, UnknownStateError, find_choosable
from agentjam._errors import AgentJamError, AlreadyConnectedError, ConnectionFailedError
from agentjam._events import SourceResponse
from agentjam._pages import construct_failure_page, construct_success_page
from agentjam._types import ConnectionGrant

RELATIVE_BASE = httpx.URL("http://callback.invalid")


@runtime_checkable
class CallbackSource(CredentialSource, Protocol):
    async def respond(self, url: str | httpx.URL) -> SourceResponse | None: ...

    async def callback(self, url: str | httpx.URL) -> ConnectionGrant: ...


def read_state_provider(url: str | httpx.URL) -> str | None:
    """The provider whose connection minted the callback's `state`, which leads it up to the last `.`."""
    state = RELATIVE_BASE.join(url).params.get("state", "")
    provider, dot, _ = state.rpartition(".")

    return provider if dot else None


def get_label(connection: CallbackSource) -> str:
    choosable = find_choosable(connection)

    return connection.provider if choosable is None else choosable.label


async def answer_callback(
    connection: CallbackSource, url: str | httpx.URL
) -> SourceResponse:
    """Finishes an authorization with `connection`, or answers its account chooser, as a page for the human."""
    chosen = await connection.respond(url)
    if chosen is not None:
        return chosen

    await connection.callback(url)

    return construct_success_page(
        f"Your {get_label(connection)} account is connected, so you can close this tab."
    )


async def receive_oauth_callback(
    sources: Sequence[CredentialSource], request: httpx.Request | str | httpx.URL
) -> SourceResponse:
    """Finishes the OAuth authorization a callback answers, or answers the account chooser it opens.

    It does so with the connection among `sources` that started it, trying each of the state's provider in turn.
    """
    url = request.url if isinstance(request, httpx.Request) else request
    provider = read_state_provider(url)
    candidates = [
        source
        for source in sources
        if isinstance(source, CallbackSource) and source.provider == provider
    ]

    for connection in candidates:
        try:
            return await answer_callback(connection, url)
        except UnknownStateError:
            continue
        except AlreadyConnectedError:
            return construct_success_page(
                f"Your {get_label(connection)} account is already connected, so you can close this tab."
            )
        except ConnectionFailedError as error:
            return construct_failure_page(str(error), error.url)
        except AgentJamError as error:
            return construct_failure_page(str(error))

    return construct_failure_page(str(UnknownStateError()))
