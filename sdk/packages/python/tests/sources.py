from collections.abc import Callable

from agentjam import (
    Account,
    AccountRevocation,
    AuthorizeRequest,
    ConnectionGrant,
    ConnectionHolder,
    ConnectionScopes,
    SkillConnection,
)
from agentjam._connections import ConnectionListener


class ConnectedSource(SkillConnection):
    """A credential source whose human is always connected, which hands `token` out, or `<name>-token` for a named one."""

    def __init__(
        self, provider: str, scopes: ConnectionScopes, token: str = "token"
    ) -> None:
        super().__init__(provider=provider, scopes=scopes)
        self._token = token

    @property
    def revoke_on_end(self) -> bool:
        return False

    async def authorize(
        self, grant: ConnectionGrant, request: AuthorizeRequest | None = None
    ) -> str | None:
        return None

    async def token(self, holder: ConnectionHolder, name: str | None = None) -> str:
        return self._token if name is None else f"{name}-token"

    async def release(self, holder: ConnectionHolder) -> None:
        pass

    def watch(self, listener: ConnectionListener) -> Callable[[], None]:
        return lambda: None


class AccountSource(ConnectedSource):
    """A connected source that knows every holder uses `account`."""

    def __init__(
        self,
        provider: str,
        scopes: ConnectionScopes,
        account: Account,
        token: str = "token",
    ) -> None:
        super().__init__(provider, scopes, token)
        self._account = account

    async def account(self, holder: ConnectionHolder) -> Account | None:
        return self._account


class RevokingSource(ConnectedSource):
    """A connected source that records the accounts it revokes."""

    def __init__(self, provider: str, scopes: ConnectionScopes) -> None:
        super().__init__(provider, scopes)
        self.revoked: list[AccountRevocation] = []

    async def revoke_account(self, revocation: AccountRevocation) -> None:
        self.revoked.append(revocation)
