# Evidence that stands up

Before a finding reaches the owner, its script is run again and a reviewer judges it blind. The reviewer sees four things and nothing else: what the finding claims, the script, what the script printed, and the requests the proxy recorded while it ran. Write the script for that reader.

## What the script must do

- **Send the request itself.** The proxy's record is the one thing in the evidence you can't write, so a script that sends no request to the affected URL proves nothing.
- **Read the response and decide from it.** The exit code comes from what the website answered, never from a constant. A script that would exit 0 whatever came back is rejected.
- **Print what it saw.** Print the status, the header or the short excerpt of the body that shows the weakness, in a line a stranger can read. Print a few dozen characters around the marker, never a whole page.
- **Exit 0 only while the weakness is there.** Exit 1 when the website's answer shows it is gone. Exit 1 as well when the request was refused by the proxy (`answer["refused"]`) or failed (`answer["error"]`), since neither shows anything about the website.
- **Be safe to run again.** It will be run at least twice more: when you call `finish`, and by the owner after a fix. It must leave the website as it found it each time.

## What the script must not do

- Hold the test account's password. Read it from `assess.account()` each time it runs. `sec finding add` refuses a script that holds it.
- Print more private data than it takes to show exposure. One field of one record that isn't the test account's, with most of its value masked, is enough.
- Depend on state an earlier step left behind, such as a cookie in a file or an id you saw once. Sign in and look the id up inside the script.
- Sleep or retry in a loop to make a timing difference look larger.

## Comparing against a control

Many weaknesses only show as a difference. The script makes both requests and prints both results:

- access control: the same request with the session and without it, or as the test account against an object that isn't its own
- reflected input: a harmless marker sent, and the same marker found unencoded in the answer
- a missing protection: the header or attribute that should be there, read from the answer and found absent

A difference in status alone is weak evidence. Show the content that shouldn't have been returned, or the header that wasn't.

## Wording the evidence field

The `--evidence` field says in one or two sentences what the script's output shows, in the same terms the output uses, so the reviewer can match one to the other. "GET /account/orders/1042 as the test account answers 200 with another customer's name" is evidence. "The endpoint is vulnerable to IDOR" is a conclusion, and belongs in the summary.
