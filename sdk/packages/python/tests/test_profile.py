import asyncio
from collections.abc import Callable
from typing import Annotated, Any, Literal

import pytest
from pydantic import AnyUrl, BaseModel, Field

from agentjam import (
    Agent,
    AgentCard,
    AgentExistsError,
    AgentJamError,
    ConnectionCard,
    CredentialChannel,
    IncomingMessage,
    IncomingTask,
    MemoryRelay,
    ProfileUpdate,
    SessionEvents,
    SessionOptions,
    Skill,
    SkillCard,
    SkillConnection,
    SkillHandler,
    StoredAgent,
    Trigger,
    TriggerCard,
    TriggerChoice,
    TriggerContext,
    TriggerHandler,
    TriggerSchedule,
    connect,
    create,
    oauth_connection,
    update,
)
from agentjam._connections import OAuthConnection
from agentjam._protocol import MessageEnvelope
from agentjam._relay.base import Connection, Draft, Receiver
from agentjam._types import AgentQuery
from agentjam.oauth import OAuthEndpoints
from tests.helpers import launch, launched, wait_until

TRANSLATE = Skill(name="translate", description="Translates text")

TRANSLATE_CARD = SkillCard(name="translate", description="Translates text")


class SummarizeInput(BaseModel):
    url: AnyUrl
    max_words: Annotated[int, Field(le=500)]


class ToneInput(SummarizeInput):
    tone: str


SUMMARIZE = Skill(
    name="summarize", description="Summarizes a document", input=SummarizeInput
)

SUMMARIZE_SCHEMA = {
    "properties": {
        "url": {"format": "uri", "minLength": 1, "title": "Url", "type": "string"},
        "max_words": {"maximum": 500, "title": "Max Words", "type": "integer"},
    },
    "required": ["url", "max_words"],
    "title": "SummarizeInput",
    "type": "object",
}


class Classification(BaseModel):
    label: str


class ScoredClassification(Classification):
    score: float


class Reminder(BaseModel):
    at: Callable[[], None]


def ignore_schedule(schedule: TriggerSchedule, context: TriggerContext) -> None:
    pass


def construct_connection(provider: str, scopes: list[str]) -> OAuthConnection:
    return oauth_connection(
        provider=provider,
        scopes=scopes,
        client_id="client-id",
        client_secret="client-secret",
        redirect_uri="https://executor.example/oauth/callback",
        endpoints=OAuthEndpoints(
            authorize=f"https://{provider}.example/authorize",
            token=f"https://{provider}.example/token",
        ),
    )


TRIAGE = Skill(
    name="triage",
    description="Triages email",
    triggers={
        "email": Trigger(
            description="A new email", config={}, on_schedule_active=ignore_schedule
        )
    },
    connections=[construct_connection("gmail", ["read"])],
)


def construct_missing(part: str) -> str:
    return f'"inbox" has no {part} on the relay, so this process can\'t handle it. Add it with update() or on the dashboard, or leave it out of the skills you pass to connect()'


async def ignore(envelope: Any) -> None:
    pass


class TestCreate:
    async def test_stores_the_agents_profile_without_connecting_it(self) -> None:
        network = MemoryRelay()

        handle = await create(
            "translator",
            network=network,
            description="Translates",
            skills=[TRANSLATE],
        )

        assert handle.name == "translator"
        assert handle.card == AgentCard(
            name="translator", description="Translates", skills=[TRANSLATE_CARD]
        )

        connection = await network.connect("translator", ignore)
        await connection.close()

    async def test_advertises_each_skills_triggers_and_connections_without_their_handlers(
        self,
    ) -> None:
        handle = await create("inbox", network=MemoryRelay(), skills=[TRIAGE])

        assert handle.card.skills == [
            SkillCard(
                name="triage",
                description="Triages email",
                triggers=[
                    TriggerCard(name="email", description="A new email", config={})
                ],
                connections=[
                    ConnectionCard(provider="gmail", scopes={"default": ["read"]})
                ],
            )
        ]

    async def test_advertises_scopes_keyed_by_token_as_they_are(self) -> None:
        scopes = {"bot": ["chat:write"], "user": ["search:read"]}
        skill = Skill(
            name="triage",
            description="Triages messages",
            connections=[SkillConnection(provider="slack", scopes=scopes)],
        )

        handle = await create("inbox", network=MemoryRelay(), skills=[skill])

        assert handle.card.skills[0].connections == [
            ConnectionCard(provider="slack", scopes=scopes)
        ]

    async def test_advertises_each_skills_input_schema_as_json_schema(self) -> None:
        handle = await create("scribe", network=MemoryRelay(), skills=[SUMMARIZE])

        assert handle.card.skills == [
            SkillCard(
                name="summarize",
                description="Summarizes a document",
                input_schema=SUMMARIZE_SCHEMA,
            )
        ]

    async def test_advertises_each_skills_output_schema_as_json_schema(self) -> None:
        class Label(BaseModel):
            label: Literal["urgent", "later"]

        classify = Skill(
            name="classify", description="Classifies an email", output=Label
        )

        handle = await create("classifier", network=MemoryRelay(), skills=[classify])

        assert handle.card.skills[0].output_schema == {
            "properties": {
                "label": {
                    "enum": ["urgent", "later"],
                    "title": "Label",
                    "type": "string",
                }
            },
            "required": ["label"],
            "title": "Label",
            "type": "object",
        }

    async def test_refuses_an_output_schema_that_cant_be_written_as_json_schema(
        self,
    ) -> None:
        remind = Skill(name="remind", description="Sets a reminder", output=Reminder)

        with pytest.raises(
            AgentJamError,
            match=r'^The output schema of the "remind" skill can\'t be written as JSON Schema: Cannot generate a JsonSchema',
        ):
            await create("scribe", network=MemoryRelay(), skills=[remind])

    async def test_refuses_an_input_schema_that_cant_be_written_as_json_schema(
        self,
    ) -> None:
        network = MemoryRelay()
        schedule = Skill(name="schedule", description="Books a meeting", input=Reminder)

        with pytest.raises(
            AgentJamError,
            match=r'^The input schema of the "schedule" skill can\'t be written as JSON Schema: Cannot generate a JsonSchema',
        ):
            await create("scribe", network=network, skills=[schedule])

        with pytest.raises(AgentJamError):
            await network.connect("scribe", ignore)

    async def test_refuses_to_replace_an_agent_that_exists(self) -> None:
        network = MemoryRelay()
        await create("translator", network=network, description="First")

        with pytest.raises(
            AgentExistsError, match=r'^An agent named "translator" already exists$'
        ):
            await create("translator", network=network, description="Second")

    async def test_updates_only_the_passed_fields_of_an_agent_that_exists_when_upserting(
        self,
    ) -> None:
        network = MemoryRelay()
        await create("translator", network=network, skills=[TRANSLATE])

        handle = await create(
            "translator", network=network, description="Now faster", upsert=True
        )

        assert handle.card == AgentCard(
            name="translator", description="Now faster", skills=[TRANSLATE_CARD]
        )

    async def test_creates_the_agent_when_upserting_one_that_doesnt_exist(
        self,
    ) -> None:
        handle = await create("translator", network=MemoryRelay(), upsert=True)

        assert handle.card == AgentCard(name="translator", description="", skills=[])

    async def test_returns_a_handle_that_connects_with_the_created_skills_handlers(
        self,
    ) -> None:
        activated: list[TriggerSchedule] = []

        def activate(schedule: TriggerSchedule, context: TriggerContext) -> None:
            activated.append(schedule)

        network = MemoryRelay()
        triage = Skill(
            name="triage",
            description="Triages email",
            triggers={
                "email": Trigger(
                    description="A new email", config={}, on_schedule_active=activate
                )
            },
        )
        handle = await create("inbox", network=network, skills=[triage])
        launched.append(await handle.connect(on_task=lambda task, agent: "Triaged"))
        alice = await launch("alice", network=network)

        await alice.schedule(
            "inbox",
            "Triage",
            skill="triage",
            trigger=TriggerChoice(name="email", config={}),
        )

        await wait_until(lambda: len(activated) == 1)


class TestUpdate:
    async def test_changes_only_the_passed_fields(self) -> None:
        network = MemoryRelay()
        await create("translator", network=network, description="Translates")

        handle = await update("translator", network=network, skills=[TRANSLATE])

        assert handle.card == AgentCard(
            name="translator", description="Translates", skills=[TRANSLATE_CARD]
        )

    async def test_refuses_an_agent_that_doesnt_exist(self) -> None:
        with pytest.raises(
            AgentJamError,
            match=r'^No agent named "translator" exists. Create it with create\(\)$',
        ):
            await update("translator", network=MemoryRelay())

    async def test_gives_connected_copies_of_the_agent_the_new_card(self) -> None:
        network = MemoryRelay()
        agent = await launch("translator", network=network)

        await update("translator", network=network, description="Now faster")

        assert agent.card.description == "Now faster"


class TestConnect:
    async def test_refuses_an_agent_that_doesnt_exist_instead_of_creating_it(
        self,
    ) -> None:
        network = MemoryRelay()

        with pytest.raises(
            AgentJamError,
            match=r'^No agent named "translator" exists. Create it with create\(\)$',
        ):
            await connect("translator", network=network)

        assert await network.create("translator", ProfileUpdate()) == StoredAgent(
            card=AgentCard(name="translator", description="", skills=[])
        )

    async def test_takes_its_card_from_the_network(self) -> None:
        network = MemoryRelay()
        await create("translator", network=network, skills=[TRANSLATE])

        async with connect("translator", network=network) as agent:
            assert agent.card.skills == [TRANSLATE_CARD]

    @pytest.mark.parametrize(
        ("part", "skill"),
        [
            ('skill named "summarize"', SkillHandler[Any, Any](name="summarize")),
            (
                '"sms" trigger on its "triage" skill',
                SkillHandler[Any, Any](
                    name="triage",
                    triggers={
                        "sms": TriggerHandler(on_schedule_active=ignore_schedule)
                    },
                ),
            ),
            (
                'slack connection on its "triage" skill',
                SkillHandler[Any, Any](
                    name="triage", connections=[construct_connection("slack", [])]
                ),
            ),
        ],
    )
    async def test_refuses_handlers_for_a_part_the_agent_doesnt_have(
        self, part: str, skill: SkillHandler[Any, Any]
    ) -> None:
        network = MemoryRelay()
        await create("inbox", network=network, skills=[TRIAGE])

        with pytest.raises(AgentJamError) as caught:
            await connect("inbox", network=network, skills=[skill])

        assert str(caught.value) == construct_missing(part)

        agent = await connect("inbox", network=network)
        await agent.close()

    async def test_refuses_a_skill_whose_output_schema_differs_from_the_stored_one(
        self,
    ) -> None:
        network = MemoryRelay()
        classify = Skill(
            name="classify", description="Classifies an email", output=Classification
        )
        await create("classifier", network=network, skills=[classify])
        changed = Skill(
            name="classify",
            description="Classifies an email",
            output=ScoredClassification,
        )

        with pytest.raises(AgentJamError) as caught:
            await connect("classifier", network=network, skills=[changed])

        assert str(caught.value) == (
            'The output schema of the "classify" skill differs from the one "classifier" has on the relay, which validates its tasks\' output. Push it with update() or on the dashboard, or leave output out of the skills you pass to connect()'
        )

    async def test_refuses_a_skill_whose_input_schema_differs_from_the_stored_one(
        self,
    ) -> None:
        network = MemoryRelay()
        await create("scribe", network=network, skills=[SUMMARIZE])
        changed = Skill(
            name="summarize", description="Summarizes a document", input=ToneInput
        )

        with pytest.raises(AgentJamError) as caught:
            await connect("scribe", network=network, skills=[changed])

        assert str(caught.value) == (
            'The input schema of the "summarize" skill differs from the one "scribe" has on the relay, which validates its tasks\' input. Push it with update() or on the dashboard, or leave input out of the skills you pass to connect()'
        )

        await update("scribe", network=network, skills=[changed])
        agent = await connect("scribe", network=network, skills=[changed])

        await agent.close()

    @pytest.mark.parametrize(
        "handler", [SUMMARIZE, SkillHandler[Any, Any](name="summarize")]
    )
    async def test_connects_a_handler_whose_input_schema_matches_or_that_leaves_it_out(
        self, handler: SkillHandler[Any, Any]
    ) -> None:
        network = MemoryRelay()
        await create("scribe", network=network, skills=[SUMMARIZE])

        async with connect("scribe", network=network, skills=[handler]) as agent:
            assert agent.card.skills[0].input_schema == SUMMARIZE_SCHEMA

    async def test_handles_proposals_for_stored_skills_it_has_no_handlers_for(
        self,
    ) -> None:
        network = MemoryRelay()
        await create("translator", network=network, skills=[TRANSLATE])

        def translate(task: IncomingTask, agent: Agent) -> str:
            return f"Translated: {task.text}"

        launched.append(await connect("translator", network=network, on_task=translate))
        alice = await launch("alice", network=network)

        task = await alice.propose("translator", "Hola", skill="translate")

        [artifact] = await task.result()
        assert (artifact.type, getattr(artifact, "text", None)) == (
            "text",
            "Translated: Hola",
        )

    async def test_knows_its_name_before_it_handles_envelopes_delivered_as_it_connects(
        self,
    ) -> None:
        names: list[str] = []

        def greet(message: IncomingMessage, agent: Agent) -> str:
            names.append(agent.name)

            return "hello"

        launched.append(await connect("eager", network=EagerRelay(), on_message=greet))

        await wait_until(lambda: names == ["eager"])

    async def test_goes_by_the_address_the_relay_connected_it_under_and_leaves_it_out_of_find_results(
        self,
    ) -> None:
        agent = await connect("eager", network=NamespacedRelay())
        launched.append(agent)

        assert agent.name == "alice/eager"
        assert await agent.find() == [BOB_EAGER]


class EagerConnection:
    def __init__(self) -> None:
        self.sent: list[Draft] = []

    @property
    def name(self) -> str:
        return "eager"

    @property
    def card(self) -> AgentCard:
        return AgentCard(name="eager", description="", skills=[])

    @property
    def claim_url(self) -> str | None:
        return None

    @property
    def payouts_url(self) -> str | None:
        return None

    @property
    def credentials(self) -> CredentialChannel | None:
        return None

    async def send(self, envelope: Draft) -> None:
        self.sent.append(envelope)

    async def find(self, query: AgentQuery) -> list[AgentCard]:
        return []

    async def close(self) -> None:
        pass


class EagerRelay:
    """A relay that delivers a message before `connect()` returns the connection."""

    def __init__(self) -> None:
        self._deliveries: set[asyncio.Future[None]] = set()

    async def create(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        return StoredAgent(card=AgentCard(name=name, description="", skills=[]))

    async def update(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        return await self.create(name, profile)

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> Connection:
        message = MessageEnvelope(
            id="m",
            sender="bob",
            to="eager",
            conversation_id="c",
            text="hi",
            history=[],
        )
        delivery = asyncio.ensure_future(receive(message))
        self._deliveries.add(delivery)
        delivery.add_done_callback(self._deliveries.discard)

        return EagerConnection()


ALICE_EAGER = AgentCard(name="alice/eager", description="", skills=[])

BOB_EAGER = AgentCard(name="bob/eager", description="", skills=[])


class NamespacedConnection(EagerConnection):
    """A connection the relay opened under alice's account-scoped address for "eager"."""

    @property
    def name(self) -> str:
        return ALICE_EAGER.name

    @property
    def card(self) -> AgentCard:
        return ALICE_EAGER

    async def find(self, query: AgentQuery) -> list[AgentCard]:
        return [ALICE_EAGER, BOB_EAGER]


class NamespacedRelay:
    """A relay that connects every agent under alice's account-scoped address."""

    async def create(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        return StoredAgent(card=ALICE_EAGER)

    async def update(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        return StoredAgent(card=ALICE_EAGER)

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> Connection:
        return NamespacedConnection()
