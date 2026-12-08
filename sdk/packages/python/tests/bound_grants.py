from functools import partial
from typing import TypeVar

from agentjam._any_of import list_leaves
from agentjam._connections import CredentialSource, bind_grant_vault
from agentjam._relay.grant_book import GrantBook, HeldWork
from agentjam._types import ConnectionHolder
from agentjam._vaults.remote import Revocation, VaultLink

Source = TypeVar("Source", bound=CredentialSource)


class BoundGrants:
    """Keeps the grants of the connections it binds in memory, as a relay that holds grants does.

    It serves tests that drive a connection without an agent: every holder is known work, and a lost grant's holders
    wait on their human.
    """

    def __init__(
        self,
        *,
        principal: str = "alice@example.com",
        principals: dict[str, str] | None = None,
        agent: str = "inbox",
    ) -> None:
        """Creates an empty book for `agent`, whose holders serve `principal` unless `principals` names their own by id."""
        self.announced: list[Revocation] = []
        """The revocations the bound connections announced to the requesters whose work held them."""
        self.lost: list[Revocation] = []
        """The lost grants whose holders the bound connections asked to connect again."""
        self._agent = agent
        self._awaiting: dict[tuple[str, str], list[str]] = {}
        named = principals or {}
        self.book = GrantBook(
            agent,
            lookup=lambda holder: HeldWork(
                principal=named.get(holder.id, principal),
                awaiting=self._awaiting.get((holder.requester, holder.id), []),
            ),
            on_revoked=lambda _notice: None,
        )

    def bind(self, source: Source) -> Source:
        """Lets `source` keep its grants here, as connecting an agent that declares it does."""
        for leaf in list_leaves(source):
            bind_grant_vault(
                leaf,
                self._agent,
                VaultLink(
                    channel=lambda: self.book,
                    announce=self._announce,
                    require_again=partial(self._require_again, leaf.provider),
                ),
            )

        return source

    async def _announce(self, revocation: Revocation) -> None:
        self.announced.append(revocation)

    async def _require_again(
        self, provider: str, loss: Revocation
    ) -> list[ConnectionHolder]:
        self.lost.append(loss)
        for holder in loss.holders:
            key = (holder.requester, holder.id)
            self._awaiting[key] = [*self._awaiting.get(key, []), provider]

        return []
