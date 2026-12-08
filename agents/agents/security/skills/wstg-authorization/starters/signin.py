"""Signs a test account in and returns the headers that carry its session, for `sec replay --signin`.

`sec replay` puts this file's text at the top of the script it records, so keep it to what signing
in takes. Change the constants to match the application, then pass the file to `sec replay`.

LOGIN_PATH is where the sign-in form posts, and USERNAME_FIELD and PASSWORD_FIELD are what its
two fields are called.
"""

import urllib.parse

import assess

LOGIN_PATH = "/login"
USERNAME_FIELD = "email"
PASSWORD_FIELD = "password"


def headers(account):
    """Signs in as one account, reading its password from the account file, and returns its session's headers."""

    form = urllib.parse.urlencode({USERNAME_FIELD: account["username"], PASSWORD_FIELD: account["password"]})
    answer = assess.fetch(
        "POST",
        assess.origin() + LOGIN_PATH,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        body=form.encode(),
    )
    cookies = "; ".join(cookie.split(";")[0] for cookie in assess.header(answer, "Set-Cookie"))

    return {"Cookie": cookies} if cookies else {}
