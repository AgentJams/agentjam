import math
import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Generic, Protocol, TypeVar

from agentjam._errors import AgentJamError
from agentjam._protocol import ProposeEnvelope
from agentjam._subscriptions import assert_subscriptions
from agentjam._types import (
    AgentCard,
    AttachmentMatch,
    AttachmentRequirement,
    AttachmentRequirements,
    MeteredPrice,
    PriceRate,
    RunMode,
    SkillCard,
    TypicalCents,
)

FIRST_SENTENCE = re.compile(r"^.*?[.!?](?=\s|$)", re.DOTALL)

REQUIREMENT_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")

MAX_REQUIREMENTS = 10

MAX_MATCHES = 20

MAX_DESCRIPTION = 500

MAX_RATES = 12

MAX_RATE_ITEM = 60

MAX_RATE_UNIT = 40

MAX_PRICE_NOTE = 500

PREVIOUS_CHOICE = "a matching file the followed-up task delivered"

RUN_SHAPES: dict[RunMode, str] = {
    "oneOff": "a one-off task",
    "cron": "a cron schedule",
    "trigger": "a triggered schedule",
}

RUN_REFUSALS: dict[RunMode, str] = {
    "oneOff": "it can't run as a one-off task",
    "cron": "it can't be scheduled on a cron",
    "trigger": "it can't be scheduled on a trigger",
}


class ProposedWork(Protocol):
    """What the network checks a proposal against its executor's card by, whether it arrived as a proposal or an
    envelope."""

    @property
    def sender(self) -> str: ...
    @property
    def skill(self) -> str | None: ...
    @property
    def cron(self) -> object | None: ...
    @property
    def trigger(self) -> object | None: ...


class NamedFile(Protocol):
    """A file as attachment requirements match it, by its name and MIME type."""

    @property
    def name(self) -> str | None: ...
    @property
    def mime_type(self) -> str | None: ...


FileT = TypeVar("FileT", bound=NamedFile)

FileT_co = TypeVar("FileT_co", bound=NamedFile, covariant=True)


@dataclass(frozen=True)
class OfferedFiles(Generic[FileT_co]):
    """The files a proposal offers its skill's attachment requirements: the ones it attaches, and the file artifacts
    of the task it follows up on."""

    attached: Sequence[FileT_co]
    previous: Sequence[FileT_co]


@dataclass(frozen=True)
class RequirementMatch(Generic[FileT]):
    """The file that met each of a skill's attachment requirements by key, and the requirements no file met."""

    included: dict[str, FileT] = field(default_factory=dict)
    unmet: list[tuple[str, AttachmentRequirement]] = field(default_factory=list)


def join_choices(choices: Sequence[str]) -> str:
    if len(choices) < 2:
        return "".join(choices)

    return f"{', '.join(choices[:-1])} or {choices[-1]}"


def get_run_mode(work: ProposedWork) -> RunMode:
    """Returns how proposed work runs: on a trigger, on a cron, or once."""
    if work.trigger is not None:
        return "trigger"

    return "oneOff" if work.cron is None else "cron"


def find_run_mode_problem(card: SkillCard, work: ProposedWork) -> str | None:
    mode = get_run_mode(work)
    if card.runs_as is None or mode in card.runs_as:
        return None

    shapes = join_choices([RUN_SHAPES[allowed] for allowed in card.runs_as])

    return f'The "{card.name}" skill runs only as {shapes}, so {RUN_REFUSALS[mode]}'


def describe_skill(card: SkillCard) -> str:
    """Names a skill along with the first sentence of its description, as a rejection listing skills shows it."""
    description = card.description.strip()
    match = FIRST_SENTENCE.match(description)
    summary = match.group(0) if match else description

    return f'"{card.name}" ({summary})' if summary else f'"{card.name}"'


def describe_missing_skill(agent: str, skills: Sequence[SkillCard]) -> str:
    """Describes why a proposal must name one of an agent's skills, listing each with its description's first sentence.

    Args:
        agent: The agent the proposal is for.
        skills: The skills the proposer can see.
    Returns:
        The refusal the requester reads.
    """
    listed = ", ".join(describe_skill(skill) for skill in skills)

    return f'"{agent}" charges for its skills, so propose again with skill set to one of: {listed}'


def list_visible_skills(card: AgentCard, viewer: str) -> list[SkillCard]:
    """Returns the skills of the agent with `card` that `viewer` can see and propose, leaving out the private ones of
    other agents."""
    return [
        skill
        for skill in card.skills
        if skill.visibility != "private" or viewer == card.name
    ]


def strip_parameters(mime_type: str) -> str:
    return mime_type.split(";")[0].strip().lower()


def is_mime_type_matching(mime_type: str, pattern: str) -> bool:
    actual, wanted = strip_parameters(mime_type), strip_parameters(pattern)
    if wanted.endswith("/*"):
        return actual.startswith(wanted[:-1])

    return actual == wanted


def is_matching(file: NamedFile, match: AttachmentMatch) -> bool:
    if match.extension is not None:
        return (file.name or "").lower().endswith(match.extension.lower())

    return (
        file.mime_type is not None
        and match.mime_type is not None
        and is_mime_type_matching(file.mime_type, match.mime_type)
    )


def match_requirements(
    requirements: AttachmentRequirements | None, offered: OfferedFiles[FileT]
) -> RequirementMatch[FileT]:
    """Matches each of a skill's attachment requirements to the first attached file that meets it, or else, when the
    requirement allows it, to the first file artifact of the followed-up task that does."""
    matched: RequirementMatch[FileT] = RequirementMatch()
    for key, requirement in (
        {} if requirements is None else requirements.must_include
    ).items():
        candidates = [*offered.attached]
        if requirement.or_previous_artifact:
            candidates += offered.previous

        file = next(
            (
                each
                for each in candidates
                if any(is_matching(each, match) for match in requirement.any_of)
            ),
            None,
        )
        if file is None:
            matched.unmet.append((key, requirement))
        else:
            matched.included[key] = file

    return matched


def list_offered_files(proposal: ProposeEnvelope) -> OfferedFiles[NamedFile]:
    """Returns the files a proposal envelope offers its skill's attachment requirements."""
    previous = [] if proposal.previous is None else proposal.previous.artifacts

    return OfferedFiles(
        attached=proposal.attachments or [],
        previous=[artifact for artifact in previous if artifact.kind == "file"],
    )


def describe_requirement(key: str, requirement: AttachmentRequirement) -> str:
    choices = [match.extension or match.mime_type or "" for match in requirement.any_of]
    if requirement.or_previous_artifact:
        choices.append(PREVIOUS_CHOICE)

    return f'"{key}" ({requirement.description}), which accepts {join_choices(choices)}'


def find_attachment_problem(
    card: SkillCard, offered: OfferedFiles[NamedFile]
) -> str | None:
    unmet = match_requirements(card.attachments, offered).unmet
    if not unmet:
        return None

    requirements = "; ".join(describe_requirement(*each) for each in unmet)

    return f'The "{card.name}" skill needs attachments the proposal doesn\'t include: {requirements}'


def find_proposal_problem(
    card: AgentCard,
    work: ProposedWork,
    offered: OfferedFiles[NamedFile],
    *,
    prepare: bool = False,
) -> str | None:
    """Returns why the network refuses work proposed to the agent with `card` before the agent sees it, judged by the
    card and the files the proposal offers, or None when it doesn't. A preparation only needs to name a skill the
    agent has."""
    visible = list_visible_skills(card, work.sender)
    skill = next((each for each in visible if each.name == work.skill), None)
    if work.skill is not None and skill is None:
        return f'"{card.name}" has no "{work.skill}" skill'

    if skill is None or prepare:
        return None

    return find_run_mode_problem(skill, work) or find_attachment_problem(skill, offered)


def find_run_modes_problem(card: SkillCard) -> str | None:
    runs_as = card.runs_as
    if runs_as is None:
        return None

    if not runs_as or len(set(runs_as)) < len(runs_as):
        return f'The "{card.name}" skill must list each of its run modes once'

    if "trigger" in runs_as and not card.triggers:
        return f'The "{card.name}" skill runs on a trigger, so it must declare at least one'

    return None


def find_match_problem(name: str, key: str, match: AttachmentMatch) -> str | None:
    if match.extension is not None:
        if match.extension.startswith(".") and len(match.extension) > 1:
            return None

        return f'The "{name}" skill\'s "{key}" attachment lists the extension "{match.extension}", which must start with a dot'

    if match.mime_type is not None and "/" in match.mime_type:
        return None

    return f'The "{name}" skill\'s "{key}" attachment lists "{match.mime_type}", which isn\'t a MIME type'


def find_requirement_problem(
    name: str, key: str, requirement: AttachmentRequirement
) -> str | None:
    if not REQUIREMENT_KEY.fullmatch(key):
        return f'The "{name}" skill\'s attachment key "{key}" must be 1 to 64 letters, digits, hyphens or underscores, starting with a letter or digit'

    if len(requirement.description) > MAX_DESCRIPTION:
        return f'The "{name}" skill\'s "{key}" attachment description must be at most {MAX_DESCRIPTION} characters'

    if not 1 <= len(requirement.any_of) <= MAX_MATCHES:
        return f'The "{name}" skill\'s "{key}" attachment must accept from 1 to {MAX_MATCHES} file types'

    problems = (find_match_problem(name, key, match) for match in requirement.any_of)

    return next((problem for problem in problems if problem is not None), None)


def find_requirements_problem(card: SkillCard) -> str | None:
    requirements = {} if card.attachments is None else card.attachments.must_include
    if len(requirements) > MAX_REQUIREMENTS:
        return f'The "{card.name}" skill must require at most {MAX_REQUIREMENTS} attachments'

    problems = (
        find_requirement_problem(card.name, key, requirement)
        for key, requirement in requirements.items()
    )

    return next((problem for problem in problems if problem is not None), None)


def is_cents(value: float) -> bool:
    return math.isfinite(value) and value >= 0


def is_typical_range(typical: TypicalCents) -> bool:
    return (
        is_cents(typical.low)
        and math.isfinite(typical.high)
        and typical.low <= typical.high
    )


def find_rate_problem(name: str, rate: PriceRate) -> str | None:
    if not 1 <= len(rate.item) <= MAX_RATE_ITEM:
        return f'The "{name}" skill\'s rates must name their item in 1 to {MAX_RATE_ITEM} characters'

    if not 1 <= len(rate.unit) <= MAX_RATE_UNIT:
        return f'The "{name}" skill\'s "{rate.item}" rate must name its unit in 1 to {MAX_RATE_UNIT} characters'

    if not is_cents(rate.cents):
        return f'The "{name}" skill\'s "{rate.item}" rate must charge a finite number of cents of at least 0'

    return None


def find_price_problem(card: SkillCard) -> str | None:
    price = card.price
    if not isinstance(price, MeteredPrice):
        return None

    hold = price.hold_cents
    if hold is not None and not (is_cents(hold) and hold > 0):
        return f'The "{card.name}" skill\'s hold_cents must be a finite number of cents above 0'

    if price.typical_cents is not None and not is_typical_range(price.typical_cents):
        return f'The "{card.name}" skill\'s typical_cents must have a low of at least 0 and no higher than its high'

    if price.note is not None and len(price.note) > MAX_PRICE_NOTE:
        return f'The "{card.name}" skill\'s price note must be at most {MAX_PRICE_NOTE} characters'

    rates = price.rates or []
    if len(rates) > MAX_RATES:
        return f'The "{card.name}" skill must list at most {MAX_RATES} rates'

    problems = (find_rate_problem(card.name, rate) for rate in rates)

    return next((problem for problem in problems if problem is not None), None)


def assert_skill_cards(skills: Sequence[SkillCard]) -> None:
    """Checks the skills an agent publishes follow the network's rules.

    Raises:
        AgentJamError: If a skill breaks one, saying how.
    """
    for card in skills:
        problem = (
            find_run_modes_problem(card)
            or find_requirements_problem(card)
            or find_price_problem(card)
        )
        if problem is not None:
            raise AgentJamError(problem)

    assert_subscriptions(skills)
