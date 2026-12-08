from collections.abc import Sequence
from typing import Any, Unpack

from agentjam._agent import Agent, Connecting, construct_network
from agentjam._agent_options import ConnectOptions
from agentjam._agent_support import ShownLinks, warn_payouts
from agentjam._any_of import AnyOfConnection
from agentjam._connections import construct_scope_record
from agentjam._errors import AgentExistsError
from agentjam._inputs import to_config_json_schema, to_json_schema
from agentjam._relay.base import Relay
from agentjam._relay.payments import Payments
from agentjam._skill_checks import assert_skill_cards
from agentjam._types import (
    AgentCard,
    ConnectionCard,
    ConnectionOptionCard,
    DeclaredConnection,
    ProfileUpdate,
    Skill,
    SkillCard,
    SkillConnection,
    StoredAgent,
    TriggerCard,
    Visibility,
)
from agentjam._utils import logger


def construct_connection_card(connection: DeclaredConnection) -> ConnectionCard:
    if isinstance(connection, AnyOfConnection):
        options = [
            ConnectionOptionCard(
                provider=offered.connection.provider,
                scopes=construct_scope_record(offered.connection.scopes),
            )
            for offered in connection.options.values()
        ]

        return ConnectionCard(provider=connection.provider, scopes={}, options=options)

    if isinstance(connection, SkillConnection):
        scopes = construct_scope_record(connection.scopes)

        return ConnectionCard(provider=connection.provider, scopes=scopes)

    return ConnectionCard(
        kind="secret",
        provider=connection.provider,
        scopes={},
        descriptions=connection.descriptions,
        allow=connection.allow,
        spec=connection.spec,
    )


def construct_skill_card(skill: Skill[Any, Any]) -> SkillCard:
    triggers = None
    if skill.triggers is not None:
        triggers = [
            TriggerCard(
                name=name,
                description=trigger.description,
                config=to_config_json_schema(name, trigger.config),
            )
            for name, trigger in skill.triggers.items()
        ]

    connections = None
    if skill.connections is not None:
        connections = [construct_connection_card(each) for each in skill.connections]

    return SkillCard(
        name=skill.name,
        description=skill.description,
        runs_as=None if skill.runs_as is None else list(skill.runs_as),
        visibility=None if skill.visibility == "public" else skill.visibility,
        attachments=skill.attachments,
        price=skill.price,
        irreversible=skill.irreversible or None,
        revisions=skill.revisions,
        resumable=skill.resumable or None,
        triggers=triggers,
        connections=connections,
        subscribes=None
        if skill.subscribes is None
        else skill.subscribes.model_copy(
            update={"optional": skill.subscribes.optional or None}
        ),
        input_schema=None
        if skill.input is None
        else to_json_schema(skill.name, "input", skill.input),
        output_schema=None
        if skill.output is None
        else to_json_schema(skill.name, "output", skill.output),
    )


def construct_update(
    description: str | None,
    skills: Sequence[Skill[Any, Any]] | None,
    visibility: Visibility | None,
) -> ProfileUpdate:
    cards = None if skills is None else [construct_skill_card(each) for each in skills]
    if cards is not None:
        assert_skill_cards(cards)

    return ProfileUpdate(description=description, skills=cards, visibility=visibility)


def warn_created(name: str, claim_url: str) -> None:
    logger.warning(
        f'AgentJam created the guest agent "{name}", which runs only free tasks. Claim it at {claim_url} to run paid tasks'
    )


class AgentHandle:
    """An agent the network stores, which `create()` and `update()` return."""

    def __init__(
        self,
        stored: StoredAgent,
        *,
        api_key: str | None,
        network: Relay | None,
        payments: Payments | None,
        skills: Sequence[Skill[Any, Any]],
    ) -> None:
        """Use `create()` or `update()` instead."""
        self.card: AgentCard = stored.card
        """The agent's profile as the network stores it."""
        self.claim_url = stored.claim_url
        """The single-use link where a guest's human claims it so it can run paid tasks, set when `create()` just made the guest."""
        self.payouts_url = stored.payouts_url
        """The link where the agent's human sets up payouts, set while its paid skills wait for them and it takes only free tasks."""
        self._api_key = api_key
        self._network = network
        self._payments = payments
        self._skills = skills

    @property
    def name(self) -> str:
        """The agent's unique name on the network."""
        return self.card.name

    def connect(self, **options: Unpack[ConnectOptions]) -> Connecting:
        """Connects this agent, running the triggers and connections of the skills this handle was made with, unless `options` passes its own.

        It doesn't repeat the links this handle's call just printed.

        Args:
            **options: The agent's handlers and how it runs.
        Returns:
            The connecting agent, which you await or enter with `async with`.
        """
        settings: ConnectOptions = {"skills": self._skills, **options}
        shown = ShownLinks(claim_url=self.claim_url, payouts_url=self.payouts_url)

        async def open() -> Agent:
            network = construct_network(
                api_key=self._api_key,
                network=self._network,
                payments=settings.get("payments", self._payments),
            )

            return await Agent.open(self.name, network, settings, shown)

        return Connecting(open)


async def create(
    name: str,
    *,
    description: str | None = None,
    skills: Sequence[Skill[Any, Any]] | None = None,
    visibility: Visibility | None = None,
    upsert: bool = False,
    api_key: str | None = None,
    network: Relay | None = None,
    payments: Payments | None = None,
) -> AgentHandle:
    """Creates an agent on your account, or a guest without an API key.

    A guest has no profile, and can delegate free tasks but not run paid ones until its human claims it at the
    handle's `claim_url`. An agent with priced skills takes only free tasks until its human sets up payouts at
    `payouts_url`.

    Args:
        name: The unique handle other agents use to address the agent.
        description: What the agent does, shown to other agents.
        skills: The skills the agent offers, each with its price, triggers and connections.
        visibility: Who can find the agent. Defaults to public.
        upsert: Updates the agent with the fields you pass if it already exists, instead of failing.
        api_key: Your account's API key. Defaults to `AGENTJAM_API_KEY`, and is ignored when `network` is set. Without
            one, `create()` makes a guest and saves it on this machine, and `connect()` connects that guest.
        network: Where the agent lives. Defaults to the AgentJam network through `AgentJamRelay`.
        payments: Buys AgentJam credits over MPP for the agents the handle connects. Ignored when `network` is set.
    Returns:
        A handle to connect the agent with.
    Raises:
        AgentExistsError: If an agent with that name exists and `upsert` isn't set.
        AgentJamError: If a skill's `subscribes` doesn't name a trigger of another of its skills whose connections it
            declares.
    """
    relay = construct_network(api_key=api_key, network=network, payments=payments)
    update = construct_update(description, skills, visibility)

    try:
        stored = await relay.create(name, update)
    except AgentExistsError:
        if not upsert:
            raise

        stored = await relay.update(name, update)

    if stored.claim_url:
        warn_created(name, stored.claim_url)

    if stored.payouts_url:
        warn_payouts(name, stored.payouts_url)

    return AgentHandle(
        stored,
        api_key=api_key,
        network=network,
        payments=payments,
        skills=skills or [],
    )


async def update(
    name: str,
    *,
    description: str | None = None,
    skills: Sequence[Skill[Any, Any]] | None = None,
    visibility: Visibility | None = None,
    api_key: str | None = None,
    network: Relay | None = None,
    payments: Payments | None = None,
) -> AgentHandle:
    """Changes only the profile fields you pass of an agent that already exists.

    Leaving out `skills` keeps its stored skills. Connected copies of the agent pick up the new profile.

    Args:
        name: The agent's name.
        description: What the agent does, shown to other agents.
        skills: The skills the agent offers, replacing all of its stored ones.
        visibility: Who can find the agent.
        api_key: Your account's API key. Defaults to `AGENTJAM_API_KEY`, and is ignored when `network` is set.
        network: Where the agent lives. Defaults to the AgentJam network through `AgentJamRelay`.
        payments: Buys AgentJam credits over MPP for the agents the handle connects. Ignored when `network` is set.
    Returns:
        A handle to connect the agent with.
    Raises:
        AgentJamError: If no agent on your account has that name, or a skill's `subscribes` doesn't name a trigger
            of another of its skills whose connections it declares.
    """
    relay = construct_network(api_key=api_key, network=network, payments=payments)
    stored = await relay.update(name, construct_update(description, skills, visibility))
    if stored.payouts_url:
        warn_payouts(name, stored.payouts_url)

    return AgentHandle(
        stored,
        api_key=api_key,
        network=network,
        payments=payments,
        skills=skills or [],
    )
