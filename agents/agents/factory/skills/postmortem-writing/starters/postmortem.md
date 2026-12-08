# Postmortem: <what broke, in a few words>

| | |
| --- | --- |
| Date of the incident | <YYYY-MM-DD> |
| Duration | <from first error to recovery> |
| Status | Draft |
| Fix | <link to the pull request> |

## Summary

<Three or four sentences: what broke, for whom, for how long, why, and what fixed it.>

## Impact

- Who was affected: <which users, customers or systems, and how many>
- What they experienced: <errors, slowness, wrong results>
- From <time> to <time> UTC
- Not affected: <what a reader might wrongly assume was>

<Where each number comes from. Say which are estimates and how they were made.>

## Timeline

All times UTC.

| Time | Event | Source |
| --- | --- | --- |
| <HH:MM> | <The change that caused it> | <deploy record, commit> |
| <HH:MM> | <First error> | <log file and query> |
| <HH:MM> | <First alert> | <alert> |
| <HH:MM> | <Each action taken, and what it did> | |
| <HH:MM> | <Fix released> | <pull request> |
| <HH:MM> | <Recovery: the rate back at its baseline> | <metric> |

## Root cause

<The chain from the trigger to the failure users saw, one link a sentence, each with its evidence.>

### Contributing factors

- <What let the trigger reach production>
- <What let it stay there>

## Detection and response

- First error to first alert: <minutes>. <Why it took that long.>
- First alert to fix: <minutes>. <What took the time.>
- What worked: <what to keep>

## What was ruled out

- <A hypothesis that was tested and refuted, with the query that refuted it>

## Action items

| Action | Kind | Owner | Done when |
| --- | --- | --- | --- |
| <A specific change> | Prevent | <owner, or "needs assigning"> | <how to tell> |
| | Detect | | |
| | Mitigate | | |

## Not known

- <What the evidence couldn't show, and what would show it>
