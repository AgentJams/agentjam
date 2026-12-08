---
name: root-cause-analysis
description: Getting from evidence to an explanation that holds. Writing hypotheses that can be proved wrong, the kinds of cause to consider, what counts as support and what is only coincidence, trying to refute before believing, and keeping the hypothesis ledger that finish checks. Read before writing evidence/hypotheses.json.
---

# Root-cause analysis

An explanation is worth handing over only when the evidence could have shown it wrong and didn't. The work is to write down each explanation, say what would refute it, and run that query.

## What you can and can't conclude here

You see what production did: its logs, metrics, alerts, errors and deploys. You don't see the code. So a root cause here is a statement about production, such as "the errors began with release 4.2.1 and occur only on the checkout route when a coupon is applied". An engineer with the repository turns that into the faulty line. Don't guess at code you can't read.

## Write hypotheses that can fail

A hypothesis names a cause and a consequence the evidence can show or contradict.

| Too vague to test | Testable |
| --- | --- |
| The deploy broke something | No request failed with this error before release 4.2.1 was deployed at 05:18, and the first failed within five minutes of it |
| The database is slow | The p99 of the orders query rose at the same minute the checkout latency did, and not before |
| It is a traffic problem | Requests a second at the onset were above every earlier peak of the week |

Write more than one. The first explanation that comes to mind is the one a recent deploy suggests, and it is right often enough to be believed without a test. Hold at least one rival beside it.

## Kinds of cause to consider

Run down this list when you have only one idea. Each kind leaves a different trace.

| Kind | Trace in the evidence |
| --- | --- |
| A change: a release, a config, a flag, a migration | A step at the time of the change. The error is absent before it and present after, on the new version only |
| An input: a new shape of request, a customer, a locale | Failures share a value that successes lack, and began when that input first appeared, with no deploy |
| A dependency: a database, a queue, another service, a third party | Timeouts and connection errors, the dependency's own latency or errors rising first, several callers failing together |
| A resource running out: memory, connections, disk, a rate limit | A slope up to a limit, then failures. Restarts clear it for a while |
| Load | Traffic above its usual peak at the onset. Everything slows together |
| State: a cache, a stuck job, bad data | Failures tied to particular records, surviving restarts and deploys, often starting at a write rather than a release |
| Time: a schedule, an expiry, a date boundary | An onset on the hour, at midnight, or at the same time each day or month |

## What counts as support

Evidence differs in strength. Say which kind yours is.

- Strongest: the consequence appears with the cause and is absent without it. Errors on the new release and none on the old one running beside it. Failures only for requests with one attribute.
- Weaker: the cause came first and the effect followed. A deploy three minutes before the onset. This is what `obs correlate` shows, and it is where most investigations start, but two things that happen together may share a cause or be unrelated.
- Weakest: the cause is plausible and nothing contradicts it. Report that as untested.

Timing alone supports a hypothesis only when you have also checked the rivals: that nothing else changed in the window, and that the effect isn't present before the cause.

## Try to refute it first

For each hypothesis, ask what you would see if it were false, and look for exactly that.

- If the release caused it, no instance of the error exists before the release. Search before it, over a week.
- If one route causes it, other routes are clean over the same minutes. Count them.
- If a dependency caused it, the dependency's trouble starts first. Compare the two onsets to the minute.

One clear contradiction refutes a hypothesis however much agrees with it. Keep the refuted ones in the ledger with the query that refuted them: they tell the engineer where not to look.

## Go one cause deeper

When a hypothesis holds, ask what made it possible, and whether the evidence can show that too. "Connections ran out" is supported, so why did they run out: more traffic, slower queries holding them longer, or a release that stopped returning them? Stop when the next step needs the code. That is the engineer's question, and the place to say so.

## Keep the ledger

`evidence/hypotheses.json` holds every hypothesis with its status and the one command that shows it. `finish` runs each command again and refuses a root cause that no supported hypothesis's query shows. `references/hypothesis-ledger.md` has the format, a worked example and what `finish` checks.

## When nothing is supported

Hand in a null root cause. Say what you tested, what you refuted, and what you couldn't test and why: the logs weren't kept that far back, no deploys could be listed, the metric had no series for the service. A plain "the evidence doesn't show a cause" with three refuted hypotheses is more use than a confident guess, since a wrong cause sends the engineer to the wrong code.
