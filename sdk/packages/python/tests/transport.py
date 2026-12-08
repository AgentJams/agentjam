import asyncio
import json
from collections.abc import Coroutine, Iterator, Mapping
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from http import HTTPStatus
from typing import Any, cast
from urllib.parse import unquote
from uuid import uuid4

from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Request, Response

from agentjam._relay.endpoints import AGENT_NAME_HEADER

JsonObject = dict[str, Any]

TRIGGER_PAGE = 2

DISPUTED_CENTS = 500

UNROUTED_TYPES = frozenset(
    {
        "collect",
        "trigger.fire",
        "trigger.subscribe",
        "trigger.stopped",
        "trigger.dispatch",
        "task.reattach",
        "task.cost",
        "session.drain",
    }
)

REQUEST_TYPES = frozenset(
    {
        "send",
        "find",
        "rate",
        "dispute",
        "reviews",
        "triggers",
        "tasks",
        "recall",
        "history",
        "task",
        "schedule",
        "schedules",
        "runs",
        "amend",
    }
)


@dataclass
class Holder:
    session: str
    socket: ServerConnection | None
    instance_id: str | None


def get_name(headers: Headers) -> str | None:
    name = headers.get(AGENT_NAME_HEADER)

    return None if name is None else unquote(name)


def get_incarnation(session: str) -> str:
    return session.split(".")[0]


def describe_unscheduled(schedule_id: str) -> str:
    return f'You scheduled no task "{schedule_id}"'


def construct_not_found(ref: str, message: str) -> JsonObject:
    return {"type": "failed", "ref": ref, "code": "agent_not_found", "message": message}


def compute_rating(reviews: list[JsonObject]) -> JsonObject:
    total = sum(review["rating"] for review in reviews)

    return {
        "average": total / len(reviews) if reviews else None,
        "count": len(reviews),
    }


class FakeTransport:
    """An in-process stand-in for the AgentJam transport that speaks its WebSocket protocol.

    Sessions outlive dropped sockets, so a client can resume them and get its unacked envelopes
    again. An agent may hold many sessions, and methods that take a name act on its latest one.
    """

    def __init__(self, keys: dict[str, str]) -> None:
        self.received: list[tuple[str, JsonObject]] = []
        self.refusals: list[int] = []
        """HTTP statuses that refuse the next upgrades, in order."""
        self.upgrades = 0
        """How many upgrade requests have arrived, refused or not."""
        self.muted = False
        """Leaves request frames unanswered while true."""
        self.failure: JsonObject | None = None
        """Answers the next request frame with this failure instead of handling it."""
        self.setup_url: str | None = None
        self.charging: dict[str, str] = {}
        """Refuses unpaid proposals to these agents with `payment_required` and the mapped reason."""
        self.trigger_schedules: dict[str, list[JsonObject]] = {}
        self.ended_triggers: dict[str, list[str]] = {}
        """The ids of the trigger schedules each agent watched that ended, which the first page reports when the agent names them."""
        self.task_summaries: dict[str, list[JsonObject]] = {}
        self.recaps: dict[str, JsonObject] = {}
        """The recap of each task, by its executor, requester and id joined with slashes."""
        self.histories: dict[str, JsonObject] = {}
        self.task_views: dict[str, JsonObject] = {}
        """The tasks each agent delegated, by the agent's name and the task's id joined with a slash."""
        self.schedule_reports: dict[str, JsonObject] = {}
        """The schedules each agent requested, by the agent's name and the schedule's id joined with a slash."""
        self.listed_schedules: dict[str, list[JsonObject]] = {}
        self.run_pages: dict[str, JsonObject] = {}
        """The page of runs each schedule gets for every query, by the agent's name and the schedule's id joined with a slash."""
        self.preparations: dict[str, str] = {}
        """The preparation each new follow-up waits on, by the agent's name and the schedule's id joined with a slash."""
        self.instance_lease = 30_000
        """Milliseconds a taken instance tells the next connection to wait."""
        self.profiles: dict[str, JsonObject] = {}
        """The agents the transport knows, by name, as their profiles are stored."""

        self._keys = keys
        self._refusing: int | None = None
        self._holders: dict[str, list[Holder]] = {}
        self._cards: dict[str, JsonObject] = {}
        self._inboxes: dict[str, dict[str, JsonObject]] = {}
        self._executors: dict[str, str] = {}
        self._reviews: list[JsonObject] = []
        self._disputes: set[str] = set()
        self._deliveries = 0
        self._accounts: set[str] = set()
        self._claim_links: dict[str, str] = {}
        self._payouts_links: dict[str, str] = {}
        self._tasks: set[asyncio.Task[None]] = set()
        self._server: Server | None = None

    @classmethod
    async def start(cls, agents: Mapping[str, str], port: int = 0) -> "FakeTransport":
        """Starts a transport that accepts each agent's own API key, given as a map from name to key."""
        keys = {f"Bearer {key}": name for name, key in agents.items()}
        transport = cls(keys)
        transport._server = await serve(
            transport._handle,
            "localhost",
            port,
            process_request=transport._verify,
            ping_interval=None,
        )

        return transport

    @property
    def port(self) -> int:
        assert self._server is not None, "The transport hasn't started"

        return cast(int, self._server.sockets[0].getsockname()[1])

    @property
    def url(self) -> str:
        return f"ws://localhost:{self.port}"

    def admit(self, name: str, key: str, claim_url: str | None = None) -> None:
        self._keys[f"Bearer {key}"] = name
        if claim_url:
            self._claim_links[name] = claim_url

    async def claim(self, name: str) -> None:
        self._claim_links.pop(name, None)
        await self.kick(name, 4205)

    def await_payouts(self, name: str, payouts_url: str) -> None:
        self._payouts_links[name] = payouts_url

    def admit_account(self, key: str) -> None:
        self._accounts.add(f"Bearer {key}")

    def is_account(self, authorization: str) -> bool:
        return authorization in self._accounts

    def store(self, card: JsonObject, name: str | None = None) -> None:
        """Stores an agent's profile under the name it connects as, as creating it would."""
        self.profiles[name or card["name"]] = card

    def frames_from(self, name: str, kind: str | None = None) -> list[JsonObject]:
        return [
            frame
            for sender, frame in self.received
            if sender == name and (kind is None or frame["type"] == kind)
        ]

    def is_connected(self, name: str) -> bool:
        return any(holder.socket is not None for holder in self._get_sessions(name))

    def count_sessions(self, name: str) -> int:
        return len(self._get_sessions(name))

    def deliver(self, name: str, envelope: JsonObject) -> None:
        """Delivers an envelope to `name`'s session, which keeps it until acked."""
        holder = self._get_holder(name)
        if holder is None:
            raise RuntimeError(f"{name} has no session")

        self._deliveries += 1
        delivery = str(self._deliveries)
        self._get_inbox(name, holder.session)[delivery] = envelope
        self._send(
            holder.socket,
            {"type": "deliver", "delivery": delivery, "envelope": envelope},
        )

    def send_raw(self, name: str, frame: JsonObject) -> None:
        holder = self._get_holder(name)
        self._send(None if holder is None else holder.socket, frame)

    def drop(self, name: str) -> None:
        """Cuts `name`'s socket without a close frame, keeping its session resumable."""
        holder = self._get_holder(name)
        if holder is not None and holder.socket is not None:
            holder.socket.transport.abort()

    async def kick(self, name: str, code: int, reason: str = "") -> None:
        holder = self._get_holder(name)
        if holder is not None and holder.socket is not None:
            await holder.socket.close(code, reason)

    @contextmanager
    def refusing(self, status: int = 503) -> Iterator[None]:
        """Refuses every upgrade with `status` until the block ends."""
        self._refusing = status
        try:
            yield
        finally:
            self._refusing = None

    def expire(self, name: str) -> None:
        """Ends `name`'s session, as when its lease expires."""
        holder = self._get_holder(name)
        if holder is not None:
            self._release(name, holder)

    async def stop(self) -> None:
        assert self._server is not None, "The transport hasn't started"

        for connection in self._server.connections:
            connection.transport.abort()

        self._server.close()
        await self._server.wait_closed()
        if self._tasks:
            await asyncio.wait(self._tasks)

    def _verify(
        self, connection: ServerConnection, request: Request
    ) -> Response | None:
        self.upgrades += 1
        refusal = self.refusals.pop(0) if self.refusals else self._refusing
        if refusal:
            return self._refuse(connection, refusal)

        authorization = request.headers.get("authorization", "")
        scoped = self._keys.get(authorization)
        name = get_name(request.headers)
        if scoped is not None and name is not None and name != scoped:
            return self._refuse(connection, 403)

        account = authorization in self._accounts and name is not None
        if account and name not in self.profiles:
            return connection.respond(
                404,
                f'No agent named "{name}" on your account. Create it with create() or on the dashboard',
            )

        return None if scoped is not None or account else self._refuse(connection, 401)

    def _refuse(self, connection: ServerConnection, status: int) -> Response:
        return connection.respond(status, HTTPStatus(status).phrase)

    async def _handle(self, socket: ServerConnection) -> None:
        headers = socket.request.headers if socket.request else Headers()
        name = (
            self._keys.get(headers.get("authorization", "")) or get_name(headers) or ""
        )

        with suppress(ConnectionClosed):
            async for message in socket:
                await self._receive(name, socket, json.loads(message))

        for holder in self._get_sessions(name):
            if holder.socket is socket:
                holder.socket = None

    async def _receive(
        self, name: str, socket: ServerConnection, frame: JsonObject
    ) -> None:
        self.received.append((name, frame))
        kind = frame["type"]

        if kind == "hello":
            self._hello(name, socket, frame)
        elif kind in REQUEST_TYPES:
            self._request(name, socket, frame)
        elif kind == "ack":
            for inbox in self._inboxes.values():
                inbox.pop(frame["delivery"], None)
        elif kind == "bye":
            holder = next(
                (h for h in self._get_sessions(name) if h.socket is socket), None
            )
            if holder is not None:
                self._release(name, holder)

            await socket.close(1000)
        else:
            raise RuntimeError(f"Unknown frame: {frame}")

    def _hello(self, name: str, socket: ServerConnection, frame: JsonObject) -> None:
        card = self.profiles.get(name, {"name": name, "description": "", "skills": []})
        resume, instance_id = frame.get("resume"), frame.get("instanceId")
        sessions = self._get_sessions(name)
        previous = next((h for h in sessions if h.session == resume), None)
        taken = (
            previous is None
            and instance_id is not None
            and any(holder.instance_id == instance_id for holder in sessions)
        )

        if taken:
            reason = {
                "message": "This instance is already connected",
                "retryAfterMs": self.instance_lease,
            }
            self._spawn(socket.close(4409, json.dumps(reason)))
            return

        incarnation = (
            str(uuid4()) if previous is None else get_incarnation(previous.session)
        )
        session = f"{incarnation}.{uuid4()}"
        holder = Holder(
            session=session,
            socket=socket,
            instance_id=instance_id if previous is None else previous.instance_id,
        )

        if previous is not None and previous.socket is not None:
            self._spawn(previous.socket.close(4410))

        self._holders[name] = [*(h for h in sessions if h is not previous), holder]
        self._cards[name] = card

        claim_url = self._claim_links.get(name)
        payouts_url = self._payouts_links.get(name)
        welcome = {
            "type": "welcome",
            "name": name,
            "card": card,
            "session": session,
            "resumed": previous is not None,
            **({"claimUrl": claim_url} if claim_url else {}),
            **({"payoutsUrl": payouts_url} if payouts_url else {}),
        }
        self._send(socket, welcome)

        for delivery, envelope in self._get_inbox(name, session).items():
            self._send(
                socket, {"type": "deliver", "delivery": delivery, "envelope": envelope}
            )

    def _request(self, name: str, socket: ServerConnection, frame: JsonObject) -> None:
        if self.muted:
            return

        failure, self.failure = self.failure, None
        reply = (
            {"type": "failed", "ref": frame["ref"], **failure}
            if failure
            else self._answer(name, frame)
        )

        self._send(socket, reply)

    def _answer(self, name: str, frame: JsonObject) -> JsonObject:
        ref = frame["ref"]

        match frame["type"]:
            case "send":
                return self._relay(name, ref, frame["envelope"])

            case "find":
                skill = frame["query"].get("skill")
                cards = [
                    {**card, "rating": compute_rating(self._get_reviews(card["name"]))}
                    for card in self._cards.values()
                    if not skill or any(s["name"] == skill for s in card["skills"])
                ]

                return {"type": "found", "ref": ref, "cards": cards}

            case "rate":
                return self._rate(name, ref, frame["review"])

            case "dispute":
                return self._dispute(name, ref, frame["taskId"])

            case "reviews":
                return {"ref": ref, **self._page(frame["query"])}

            case "triggers":
                schedules = self.trigger_schedules.get(name, [])
                start = int(frame.get("cursor", 0))
                end = start + TRIGGER_PAGE
                next_page = {"next": str(end)} if end < len(schedules) else {}
                ended = self.ended_triggers.get(name)
                watching = frame.get("watching")
                endings = (
                    {
                        "ended": [
                            each for each in watching if each["scheduleId"] in ended
                        ]
                    }
                    if ended is not None and watching is not None
                    else {}
                )

                return {
                    "type": "listed",
                    "ref": ref,
                    "schedules": schedules[start:end],
                    **next_page,
                    **endings,
                }

            case "tasks":
                tasks = self.task_summaries.get(name, [])

                return {"type": "summarized", "ref": ref, "tasks": tasks}

            case "recall":
                return self._recall(name, ref, frame["task"])

            case "history":
                history = self.histories.get(name, {"tasks": []})

                return {"type": "chronicled", "ref": ref, **history}

            case "task":
                task_id = frame["taskId"]
                if (task := self.task_views.get(f"{name}/{task_id}")) is None:
                    return construct_not_found(
                        ref, f'You delegated no task "{task_id}"'
                    )

                return {"type": "inspected", "ref": ref, "task": task}

            case "schedule":
                schedule_id = frame["scheduleId"]
                report = self.schedule_reports.get(f"{name}/{schedule_id}")
                if report is None:
                    return construct_not_found(ref, describe_unscheduled(schedule_id))

                return {"type": "surveyed", "ref": ref, "schedule": report}

            case "schedules":
                schedules = self.listed_schedules.get(name, [])

                return {"type": "catalogued", "ref": ref, "schedules": schedules}

            case "runs":
                key = f"{name}/{frame['scheduleId']}"
                runs = self.run_pages.get(key, {"tasks": []})

                return {"type": "itemized", "ref": ref, **runs}

            case "amend":
                return self._amend(name, ref, frame["scheduleId"], frame["then"])

            case unknown:
                raise RuntimeError(f"Unknown request: {unknown}")

    def _recall(self, name: str, ref: str, task: JsonObject) -> JsonObject:
        recap = self.recaps.get(f"{name}/{task['requester']}/{task['taskId']}")
        if recap is None:
            message = f'"{name}" didn\'t work on task "{task["taskId"]}"'

            return {
                "type": "failed",
                "ref": ref,
                "code": "forbidden",
                "message": message,
            }

        return {"type": "recalled", "ref": ref, "task": recap}

    def _amend(
        self, name: str, ref: str, schedule_id: str, then: JsonObject | None
    ) -> JsonObject:
        key = f"{name}/{schedule_id}"
        report = self.schedule_reports.get(key)
        if report is None:
            return construct_not_found(ref, describe_unscheduled(schedule_id))

        schedule = {
            field: value
            for field, value in report.items()
            if field not in {"finished", "preparation", "then"}
        }
        preparation_id = self.preparations.get(key) if then else None
        kept = report.get("then") if preparation_id else then

        return {
            "type": "amended",
            "ref": ref,
            "schedule": {**schedule, **({"then": kept} if kept else {})},
            **({"preparationId": preparation_id} if preparation_id else {}),
        }

    def _relay(self, name: str, ref: str, envelope: JsonObject) -> JsonObject:
        if envelope["type"] in UNROUTED_TYPES:
            return {"type": "sent", "ref": ref}

        to = envelope["to"]
        if self.count_sessions(to) == 0:
            message = f'No agent named "{to}" is connected'

            return {
                "type": "failed",
                "ref": ref,
                "code": "agent_not_found",
                "message": message,
            }

        if envelope["type"] == "task.propose" and (reason := self.charging.get(to)):
            setup = {"setupUrl": self.setup_url} if self.setup_url else {}

            return {
                "type": "failed",
                "ref": ref,
                "code": "payment_required",
                "message": f"Payment required: {reason}",
                "reason": reason,
                **setup,
            }

        if envelope["type"] == "task.accept":
            self._executors[f"{to}/{envelope['replyTo']}"] = name

        stamped = {**envelope, "from": name}
        self.deliver(
            to, {**stamped, "history": []} if stamped["type"] == "message" else stamped
        )

        return {"type": "sent", "ref": ref}

    def _rate(self, name: str, ref: str, draft: JsonObject) -> JsonObject:
        executor = self._executors.get(f"{name}/{draft['taskId']}")
        if executor is None:
            message = f'"{name}" requested no task "{draft["taskId"]}"'

            return {
                "type": "failed",
                "ref": ref,
                "code": "forbidden",
                "message": message,
            }

        review = {
            "_id": f"{len(self._reviews):024x}",
            "requester": name,
            "executor": executor,
            "createdAt": "2026-11-01T00:00:00.000Z",
            **draft,
        }
        self._reviews.append(review)

        return {"type": "rated", "ref": ref, "review": review}

    def _dispute(self, name: str, ref: str, task_id: str) -> JsonObject:
        key = f"{name}/{task_id}"
        if key not in self._executors:
            message = f'"{name}" requested no task "{task_id}"'

            return {
                "type": "failed",
                "ref": ref,
                "code": "forbidden",
                "message": message,
            }

        if key in self._disputes:
            message = f'Task "{task_id}" is already disputed'

            return {
                "type": "failed",
                "ref": ref,
                "code": "conflict",
                "message": message,
            }

        self._disputes.add(key)
        dispute = {"taskId": task_id, "status": "open", "chargedCents": DISPUTED_CENTS}

        return {"type": "disputed", "ref": ref, "dispute": dispute}

    def _page(self, query: JsonObject) -> JsonObject:
        cursor, limit = query.get("cursor"), query.get("limit", 20)
        newest = [
            review
            for review in reversed(self._get_reviews(query["name"]))
            if cursor is None or review["_id"] < cursor
        ]
        reviews = newest[:limit]
        next_page = {"next": reviews[-1]["_id"]} if len(newest) > limit else {}

        return {"type": "reviewed", "reviews": reviews, **next_page}

    def _get_reviews(self, executor: str) -> list[JsonObject]:
        return [review for review in self._reviews if review["executor"] == executor]

    def _get_sessions(self, name: str) -> list[Holder]:
        return self._holders.get(name, [])

    def _get_holder(self, name: str) -> Holder | None:
        sessions = self._get_sessions(name)

        return sessions[-1] if sessions else None

    def _release(self, name: str, holder: Holder) -> None:
        remaining = [
            session for session in self._get_sessions(name) if session is not holder
        ]
        self._holders[name] = remaining
        if remaining:
            return

        del self._holders[name]
        self._cards.pop(name, None)

    def _get_inbox(self, name: str, session: str) -> dict[str, JsonObject]:
        return self._inboxes.setdefault(f"{name}/{get_incarnation(session)}", {})

    def _send(self, socket: ServerConnection | None, frame: JsonObject) -> None:
        if socket is None:
            return

        async def send() -> None:
            with suppress(ConnectionClosed):
                await socket.send(json.dumps(frame))

        self._spawn(send())

    def _spawn(self, work: Coroutine[Any, Any, None]) -> None:
        task = asyncio.get_running_loop().create_task(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
