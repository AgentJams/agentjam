---
name: false-positives
description: How to tell a real weakness from something that only looks like one before it reaches the owner. The ordinary explanations to rule out, the control request every claim needs, how the blind review judges a finding, and what to do when a finding is refused or stops reproducing.
---

# Handling false positives

A report with one false finding costs the owner an afternoon and costs every other finding its credibility. Each finding is therefore checked three times: by you before recording it, by its own script when you call `finish`, and by a reviewer who sees only the finding, the script, its output and the proxy's record of its requests. This guide is about passing the first check honestly, so the other two confirm what you already know.

## Rule out the ordinary explanations

Before recording anything, ask what else would produce the same observation.

- **The proxy answered, not the website.** A response carrying an `X-Sec-Proxy` header is the sandbox's refusal. `assess.fetch` marks it as `refused`. It says nothing about the website.
- **The observation comes from a scanner, not from you.** What `sec check` and `sec check scan` write to `checks.json` are leads. Many are true and unimportant, and some are wrong for this application. Verify each one you mean to record with your own request.
- **A 200 that isn't success.** Many applications answer 200 with a sign-in page, an error page or an empty result. Read the body. Compare it with the body of a request you know was refused.
- **A reflection that is encoded.** A marker that comes back with its special characters encoded for the place it lands in is the application working correctly. Look at the raw response, at the exact place it landed.
- **A difference that is noise.** Response times, lengths and orderings vary between identical requests. Repeat both sides of a comparison before reading meaning into a difference.
- **Data that is meant to be public.** A product list, a public profile or a published API key for a client-side service isn't an exposure. Ask whether the application treats it as private anywhere.
- **A header that is missing where it doesn't matter.** A framing protection missing from a JSON answer, or a cache directive missing from a public stylesheet, protects nothing. Check the pages where it does matter.
- **A feature, not a flaw.** Some applications let every signed-in user see what you expected to be private. Look for what the application's own pages say before calling it broken access control.

`references/checklist.md` lists the questions to answer for each common kind of finding.

## Every claim needs a control

A finding says "the website does X when it should do Y". The evidence shows both: the request where it did X, and a request that shows what a correct answer looks like on this website. The control is usually one of these:

- the same request without the session, or with a session that owns the object
- the same request with an ordinary value in place of the marker
- a neighbouring page that does send the header, set the attribute or refuse the request

A script that makes both requests and prints both results is far harder to doubt than one that prints a single status.

## How the review judges a finding

The reviewer hasn't seen the website, the conversation or your reasoning. It confirms a finding only when all of these hold:

- the script actually sent requests to the affected URL, according to the proxy's record
- the script's exit code depends on what the website answered
- the printed output shows what the finding claims, in terms that match the evidence field
- the claim doesn't go beyond what the output shows

It refuses a finding whose script exits 0 unconditionally, prints nothing, makes no request, or shows something weaker than the claim. A refusal comes back with the reviewer's reason.

## When a finding is refused or stops reproducing

- **It stopped reproducing.** Run `sec repro <id>` and read the output. If the website's behaviour really changed, or you can no longer show it, drop it with the reason. If the script was fragile (it depended on an id or a session that has changed), fix the script so it finds what it needs itself, and record the finding again.
- **The reviewer refused it and was right.** Drop it: `sec finding drop <id> --reason "..."`. The report lists it as not confirmed, with the reason, which is useful to the owner in its own right.
- **The reviewer refused it and the weakness is real.** The evidence was too thin. Record the finding again with a script that prints the proof and its control. A verdict on unchanged evidence doesn't change, so repeating `finish` without changing the script achieves nothing.
- **You are not sure.** Then it isn't a finding. Mention it in `summary.md` as something worth the owner's look, and say what you saw.

Never weaken a script's check to make it pass, and never record a finding you couldn't show in order to have something to report. A clean report with honest coverage is a good result.
