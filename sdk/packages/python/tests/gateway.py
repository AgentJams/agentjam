import json
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import unquote

import httpx
import respx

from tests.oauth_vault import FakeOAuthVault
from tests.transport import FakeTransport, JsonObject

AGENT_PATH = re.compile(r"^/agents/([^/]+)$")


@dataclass(frozen=True)
class Refusal:
    status: int
    retry_after: str | None = None


def construct_failure(status: int, message: str) -> httpx.Response:
    return httpx.Response(status, json={"success": False, "data": {"message": message}})


class FakeGateway:
    """A stand-in for the API gateway's agent routes, mocked on `router` under `url`.

    It stores the agents accounts create and update in `transport`, and admits each guest to it
    under the name it asks for.
    """

    def __init__(
        self,
        router: respx.MockRouter,
        transport: FakeTransport,
        url: str = "https://gateway.test",
    ) -> None:
        self.url = url
        self.requests: list[str] = []
        self.bodies: list[JsonObject] = []
        self.names: list[str] = []
        """The names guests asked for, in order."""
        self.taken: set[str] = set()
        """Names taken by registered agents or earlier guests."""
        self.refusal: Refusal | None = None
        """Answers the next guest request with this status instead of creating a guest."""
        self.payouts_url: str | None = None
        self.guest_namespace: str | None = None
        """Prefixes the names it answers guests with."""
        self.vault = FakeOAuthVault()
        """Answers the OAuth grant routes of the gateway and its proxy before the agent routes."""
        self._transport = transport
        self._guests = 0

        router.route(url__startswith=url).mock(side_effect=self._receive)

    @property
    def proxy_url(self) -> str:
        return f"{self.url}/proxy"

    def create_guest(self, name: str) -> JsonObject:
        """Creates a guest without a request."""
        self._guests += 1
        self.taken.add(name)
        guest = {
            "name": f"{self.guest_namespace}/{name}" if self.guest_namespace else name,
            "key": f"guest-key-{self._guests}",
            "claimUrl": f"https://agentjam.com/claim/token-{self._guests}",
        }

        self._transport.admit(name, guest["key"], guest["claimUrl"])

        return guest

    async def _receive(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if (answer := await self.vault.answer(request, path)) is not None:
            return answer

        body: JsonObject = json.loads(request.content or b"{}")
        self.requests.append(f"{request.method} {path}")
        self.bodies.append(body)

        if request.method == "POST" and path == "/agents/guests":
            return self._create_guest(body)

        if not self._transport.is_account(request.headers.get("authorization", "")):
            return construct_failure(401, "Use an API key from your account's settings")

        if request.method == "POST" and path == "/agents":
            return self._create(body)

        match = AGENT_PATH.match(request.url.raw_path.decode())
        if request.method == "PATCH" and match:
            return self._update(unquote(match[1]), body)

        return httpx.Response(404, json={})

    def _create(self, body: JsonObject) -> httpx.Response:
        name = body.get("name", "")
        if name in self.taken or name in self._transport.profiles:
            return construct_failure(409, f'An agent named "{name}" already exists')

        card = {
            "name": name,
            "description": body.get("description", ""),
            "skills": body.get("skills", []),
        }
        self._transport.store(card)
        data = {**card, "visibility": "public", **self._await_payouts(name)}

        return httpx.Response(200, json={"success": True, "data": data})

    def _update(self, name: str, body: JsonObject) -> httpx.Response:
        stored = self._transport.profiles.get(name)
        if stored is None:
            return construct_failure(404, f'No agent named "{name}" exists')

        changes: JsonObject = {
            key: body[key] for key in ("description", "skills") if key in body
        }
        card = {**stored, **changes}
        self._transport.store(card)
        data = {**card, **self._await_payouts(name)}

        return httpx.Response(200, json={"success": True, "data": data})

    def _await_payouts(self, name: str) -> dict[str, Any]:
        if not self.payouts_url:
            return {}

        self._transport.await_payouts(name, self.payouts_url)

        return {"payoutsUrl": self.payouts_url}

    def _create_guest(self, body: JsonObject) -> httpx.Response:
        name = body.get("name", "")
        self.names.append(name)
        if name in self.taken:
            return httpx.Response(409, json={"success": False, "data": {}})

        refusal, self.refusal = self.refusal, None
        if refusal is None:
            return httpx.Response(
                200, json={"success": True, "data": self.create_guest(name)}
            )

        headers = {"retry-after": refusal.retry_after} if refusal.retry_after else {}

        return httpx.Response(
            refusal.status, headers=headers, json={"success": False, "data": {}}
        )
