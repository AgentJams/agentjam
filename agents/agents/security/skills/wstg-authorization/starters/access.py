"""Compares what one address returns to a signed-out visitor and to the test account.

Exits 0 only while the signed-out request is given what should need a session. Change the
constants to match the application, then pass the file to `sec finding add --repro`.

URL is the address that should need a session, and MARKER is text only the signed-in page shows.
LOGIN_PATH is where the sign-in form posts, and USERNAME_FIELD and PASSWORD_FIELD are what its
two fields are called.
"""

import sys
import urllib.parse

import assess

URL = assess.origin() + "/account"
MARKER = "Sign out"
LOGIN_PATH = "/login"
USERNAME_FIELD = "email"
PASSWORD_FIELD = "password"


def session_cookie():
    """Signs in as the test account and returns its cookies, reading the password from the account file."""

    account = assess.account()
    form = urllib.parse.urlencode({USERNAME_FIELD: account["username"], PASSWORD_FIELD: account["password"]})
    answer = assess.fetch(
        "POST",
        assess.origin() + LOGIN_PATH,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        body=form.encode(),
    )

    return "; ".join(cookie.split(";")[0] for cookie in assess.header(answer, "Set-Cookie"))


def shown(answer):
    position = assess.text(answer).find(MARKER)

    return f"status {answer['status']}, marker {'present' if position >= 0 else 'absent'}"


signed_out = assess.fetch("GET", URL)

if signed_out["refused"] or signed_out["error"]:
    print(f"No answer from the website: {signed_out['refused'] or signed_out['error']}")
    sys.exit(1)

print(f"Signed out:  {shown(signed_out)}")

if assess.account():
    signed_in = assess.fetch("GET", URL, headers={"Cookie": session_cookie()})
    print(f"Signed in:   {shown(signed_in)}")

sys.exit(0 if signed_out["status"] == 200 and MARKER in assess.text(signed_out) else 1)
