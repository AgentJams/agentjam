---
name: postmortem-writing
description: Writing an incident up so it doesn't happen again. A blameless account built from the evidence, with a timeline, measured impact, the root cause and what let it through, how it was detected, and action items someone can own. Read when an incident's fix is in and its story needs telling.
---

# Postmortem writing

A postmortem exists so the same failure, and the failures like it, don't recur. It succeeds when a reader who wasn't there understands what happened and why, and when its action items get done. Everything in it is judged against those two.

## Write from the evidence

Every time, number and cause in a postmortem comes from something you can point to: a log line, a metric, a deploy record, a commit, the hypothesis ledger. Where the evidence is silent, say so. A guess written as fact is worse than a gap, since readers act on it.

Build it from what the investigation left:

| Section | Comes from |
| --- | --- |
| Timeline | `obs timeline`, the deploys, the alerts, the pull request's times |
| Impact | The error rate and the count of distinct failures before, during and after |
| Root cause | The supported hypothesis and its query, and what the engineer found in the code |
| What was ruled out | The refuted hypotheses |
| Detection | The first error against the first alert against the first human action |

## Blameless means systems, not people

Describe what the system allowed, not who erred. People act reasonably on what they can see at the time, so when someone made a mistake, the finding is what made the mistake easy and what failed to catch it.

| Instead of | Write |
| --- | --- |
| The developer forgot to handle a missing coupon | The checkout handler assumed every order has a coupon, and no test covered an order without one |
| The reviewer missed it | The change touched the handler's inputs, and review had no check that prompted a look at callers |
| The on-call engineer was slow to respond | The alert fired eleven minutes after the first error, since it averaged over ten minutes |

Name roles and systems, not individuals. This isn't politeness: an account that blames gets less honest input the next time.

## The parts

`starters/postmortem.md` is the document to fill in. What each part must do:

**Summary.** Three or four sentences a reader can stop after: what broke, for whom, for how long, why, and what fixed it.

**Impact.** Numbers with their source: who was affected and how many, what they experienced, from when to when. Say what wasn't affected when a reader would otherwise assume the worst. If a number is an estimate, say how it was made.

**Timeline.** In UTC, one event a line, starting at the change that caused it and not at the alert. Include the cause, the first error, the first alert, each action taken and what it did, the fix and the recovery. A timeline that begins at the page hides the most useful interval, which is the one before anyone knew.

**Root cause.** The chain from the trigger to the user-visible failure, each link backed by evidence. Then go past the trigger: what let it reach production, and what let it stay there. Ask why of each answer until the next answer would be outside the team's reach, which usually takes three to five steps. Most incidents have one trigger and several conditions that let it through. List those separately as contributing factors.

**Detection and response.** How long from the first error to the first alert, and from the alert to the fix. What made each interval as long as it was. What worked: say that too, since it is what to keep.

**What was ruled out.** The explanations that were tested and refuted. They save the next investigator the same work.

**Action items.** See below.

## Action items someone can do

An action item is a specific change with an owner and a way to tell it is done. "Improve monitoring" is a wish. "Alert when checkout's error rate is above 2% for two minutes, owned by the payments team" is an action item.

Sort each by what it does, and prefer the earlier kinds:

| Kind | Does | Example |
| --- | --- | --- |
| Prevent | Makes the failure impossible or caught before release | A test for an order without a coupon |
| Detect | Shortens the time to knowing | An alert on the error rate of the new release against the old |
| Mitigate | Shrinks the damage when it happens | A staged rollout that stops at 5% on errors |
| Respond | Speeds the fix | A runbook step for rolling checkout back |

Keep the list short. Three items that get done beat ten that don't. Each item should follow from something the root cause or the detection section showed, and an item with no such link doesn't belong.

Leave the owner and the date blank when you don't know them, and say that they need assigning. Never invent an owner.

## Before handing it in

- Every time is in UTC and has a source.
- The timeline starts at the cause.
- Every number says what it counts and where it came from.
- No sentence names or blames a person.
- The root cause section explains what let the trigger through, not only the trigger.
- Every action item could be closed by someone, and each traces to a finding.
- What isn't known is stated as not known.
