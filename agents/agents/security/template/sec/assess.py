"""What a script written during an assessment can import: the scope, the test account and a held request.

A re-demonstration script starts with `import assess`, sends its requests with `assess.fetch`, and
exits 0 only when the weakness it demonstrates is still there:

    import assess, sys
    answer = assess.fetch("GET", assess.origin() + "/account")
    sys.exit(0 if assess.header(answer, "X-Frame-Options") == [] else 1)
"""

import common
import twoaccounts

_policy = None


def policy():
    global _policy
    _policy = _policy or common.load_policy()

    return _policy


def origin():
    return policy()["origin"]


def account(name=None):
    """A test account, as {"username", "password", ...}, or None when the test has no such account.

    Without a name it is the first account, and "second" names the other when the requester gave two.
    Read the password from here each time a script runs. Never write it into a script, a finding or the report.
    """

    return common.account(name)


def accounts():
    """The names of the test accounts the requester gave: none, "first", or "first" and "second"."""

    return list(common.accounts())


def fetch(method, url, headers=None, body=None):
    """Sends one request to the origin, without following a redirect, and returns its status, headers and body."""

    return common.fetch(policy(), method, url, headers=headers, body=body)


def header(answer, name):
    return common.header(answer, name)


def text(answer):
    return common.text_of(answer)


def compare_access(url, marker, owner, other, signin):
    """Compares what one address returns to its owner, to another account and to nobody, and returns an exit code.

    `marker` is text only the owner's content holds, and `signin(account)` returns the headers that
    carry an account's session. The three requests are GETs, and what is printed is each answer's
    status and whether it holds the marker, never the content itself.

    Returns 0 while the other account is given the owner's content, 1 when it is refused or shown
    something else, and 3 when the comparison shows nothing: the owner's own answer doesn't hold the
    marker, or a signed-out visitor's does, so the content is public.
    """

    return twoaccounts.compare(policy(), url, marker, owner, other, signin)
