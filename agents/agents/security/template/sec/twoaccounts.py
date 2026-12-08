"""Compares one address across two test accounts, which is how access control between users is shown directly.

The owner's answer says what the content is, the other account's says whether it is given away,
and a signed-out visitor's says whether it was ever private. Every request is a GET, so nothing
of either account is changed, and no answer's content is printed or kept.
"""

import common
import findings
import policy as rules

EXPOSED, HELD, NOTHING_SHOWN = 0, 1, 3
HELD_LINE = "Access control held:"
REPLAY_DIR = "replay"
CATEGORY = "ATHZ"
DEFAULT_VECTOR = "CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N"
OBJECT_REFERENCE_CWE = 639
MIN_MARKER_CHARS = 4
DEFAULT_FIX = (
    "Check on every request that the object belongs to the signed-in account, or that the account's role may read it, "
    "before returning it, and apply the same check to every endpoint that takes this kind of identifier."
)
TAIL = '''

# INVARIANT: sec replay added what follows, which exits 0 only while the other account is still given the owner's content.
import sys

import assess

sys.exit(assess.compare_access({url!r}, {marker!r}, owner={owner!r}, other={other!r}, signin=headers))
'''


def shown(answer, marker):
    if answer["refused"] or answer["error"]:
        return f"no answer ({answer['refused'] or answer['error']})"

    return f"status {answer['status']}, marker {'present' if marker in common.text_of(answer) else 'absent'}"


def holds(answer, marker):
    return not answer["refused"] and not answer["error"] and 200 <= answer["status"] < 300 and marker in common.text_of(answer)


def session(signin, name):
    held = common.account(name)

    if held is None:
        raise common.Problem(f"The task has no {name} test account. Its accounts are: {', '.join(common.accounts()) or 'none'}")

    headers = signin(held)

    if not isinstance(headers, dict) or not headers:
        raise common.Problem(f"headers(account) returned no headers for the {name} account, so it isn't signed in")

    return headers


def compare(policy, url, marker, owner, other, signin, fetch=common.fetch):
    """Sends the three requests of one comparison, prints what each showed, and returns the comparison's exit code."""

    if owner == other:
        raise common.Problem("A comparison needs two different accounts")

    if not rules.url_in_scope(policy, url):
        raise common.Problem(f"{url} is outside the scope of this test")

    answers = {
        f"As the {owner} account, which owns it": fetch(policy, "GET", url, headers=session(signin, owner)),
        f"As the {other} account": fetch(policy, "GET", url, headers=session(signin, other)),
        "Signed out": fetch(policy, "GET", url),
    }

    for who, answer in answers.items():
        print(f"{who}: {shown(answer, marker)}")

    by_owner, by_other, signed_out = (holds(answer, marker) for answer in answers.values())

    if not by_owner:
        print("The owner's own answer doesn't hold the marker, so there is nothing to compare.")
        return NOTHING_SHOWN

    if signed_out:
        print("A signed-out visitor is shown the marker too, so the content is public and no account's alone.")
        return NOTHING_SHOWN

    if by_other:
        print(f"Exposed: the {other} account is given the {owner} account's content.")
        return EXPOSED

    print(f"{HELD_LINE} the {other} account isn't given the {owner} account's content.")
    return HELD


def script_text(signin_source, url, marker, owner, other):
    """A re-demonstration script: the task's own sign-in code, then the comparison."""

    if "def headers(" not in signin_source:
        raise common.Problem("The sign-in file must define headers(account), which returns the headers that carry an account's session")

    return signin_source.rstrip() + TAIL.format(url=url, marker=marker, owner=owner, other=other)


def finding_fields(arguments, path, output):
    """What a comparison that showed an exposure is recorded as, in the words of the comparison itself."""

    owner, other, url = arguments.owner, getattr(arguments, "as"), arguments.url

    return {
        "title": arguments.title or f"The {other} test account is given content that belongs to the {owner} test account",
        "category": CATEGORY,
        "url": url,
        "severity": arguments.severity,
        "cvss": arguments.cvss or (None if arguments.severity else DEFAULT_VECTOR),
        "cwe": OBJECT_REFERENCE_CWE,
        "summary": (
            f"A request for {url} made with the {other} test account's session is answered with the content the {owner} test account "
            "owns, and the same request made signed out is not. The server checks that there is a session, and not that the object belongs to it."
        ),
        "steps": [
            f"Sign in as the {owner} test account and request {url}: the answer holds text only that account's content has",
            f"Sign in as the {other} test account and request the same address",
            f"The {other} account's answer holds that text as well, and a signed-out request's doesn't",
        ],
        "evidence": output.strip(),
        "fix": arguments.fix or DEFAULT_FIX,
        "repro": path,
    }


def replay(policy, arguments):
    """Runs one comparison and records a finding, with the script that repeats it, when the other account sees the owner's content.

    Returns the comparison's exit code and what to tell whoever ran it.
    """

    owner, other = arguments.owner, getattr(arguments, "as")
    missing = [name for name in (owner, other) if common.account(name) is None]

    if owner == other:
        raise common.Problem("A comparison needs two different accounts, so --as and --owner can't name the same one")

    if missing:
        raise common.Problem(f"The task has no {missing[0]} test account, so there are no two accounts to compare. Its accounts are: {', '.join(common.accounts()) or 'none'}")

    if not rules.url_in_scope(policy, arguments.url):
        raise common.Problem(f"{arguments.url} is outside the scope of this test")

    if len(arguments.marker.strip()) < MIN_MARKER_CHARS:
        raise common.Problem(f"Give a --marker of at least {MIN_MARKER_CHARS} characters that only the {owner} account's content holds")

    if findings.holds_secret(arguments.marker):
        raise common.Problem("The marker is a test account's password. Use text the owner's content shows instead")

    source = findings.checked_script(arguments.signin).read_text(encoding="utf-8")
    name = f"{REPLAY_DIR}/{owner}-{other}-{len(list((common.project() / REPLAY_DIR).glob('*.py'))) + 1}.py"
    script = common.project() / name
    script.parent.mkdir(parents=True, exist_ok=True)
    script.write_text(script_text(source, arguments.url, arguments.marker, owner, other), encoding="utf-8")
    result = findings.run_script(script)

    # WARNING: a script that fails for any reason exits 1 as well, so only the comparison's own
    # line says the check held. Anything else is reported as a comparison that showed nothing.
    if result["exitCode"] == HELD and HELD_LINE in result["output"]:
        return HELD, f"{result['output']}Nothing was recorded."

    if result["exitCode"] != EXPOSED:
        raise common.Problem(f"The comparison showed nothing, so nothing was recorded.\n{result['output']}")

    finding = findings.add(policy, finding_fields(arguments, name, result["output"]))

    return EXPOSED, f"{result['output']}Recorded {finding['id']} ({finding['severity']}), with {finding['repro']} as the script that shows it again."

