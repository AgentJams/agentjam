"""Re-demonstrates one finding. Exits 0 only while the weakness is still there.

Copy this file into the project, change the request and the check, and pass it to
`sec finding add --repro`. It is run again before the report is delivered, and by the owner
after a fix, so it must leave the website as it found it.

URL is the page the finding is about, on the origin under test. HEADER is the response header
whose absence is the weakness in this example.
"""

import sys

import assess

URL = assess.origin() + "/"
HEADER = "X-Content-Type-Options"

answer = assess.fetch("GET", URL)

if answer["refused"] or answer["error"]:
    print(f"No answer from the website: {answer['refused'] or answer['error']}")
    sys.exit(1)

values = assess.header(answer, HEADER)

print(f"GET {URL} answered {answer['status']}")
print(f"{HEADER}: {values or 'not sent'}")

sys.exit(0 if answer["status"] == 200 and not values else 1)
