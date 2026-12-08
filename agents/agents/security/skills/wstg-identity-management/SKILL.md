---
name: wstg-identity-management
description: Testing area WSTG-IDNT. How to check the way the application creates and identifies accounts without harming real users. Role definitions, the registration process, account provisioning, whether accounts can be enumerated, and how email addresses are verified.
---

# Identity management (WSTG-IDNT)

This area asks how someone becomes a user of the application and what the application reveals about who its users are. It sits before authentication: a sign-in can be flawless and still be undermined by a registration that hands out accounts it shouldn't, or by answers that tell a stranger which accounts exist.

## What correct looks like

- Registration, sign-in and account recovery answer the same way, and in about the same time, whether or not the account exists.
- A new account gets the least privileged role, and nothing the visitor sends can choose a higher one.
- An email address or phone number is treated as belonging to an account only after its owner has proved control of it.
- The roles the application has are separated: what an ordinary user can reach doesn't include what an administrator's role is for.
- Usernames are compared consistently, so two accounts can't be made to look like one.

## The short pass

1. From `map.json`, list the pages that create or identify accounts: sign-up, sign-in, password recovery, invitation, profile.
2. For sign-in and recovery, compare the answer for the test account's username with the answer for a username that certainly doesn't exist (a long random one). Compare status, body and any redirect. Two requests each are enough.
3. Read the sign-up form's fields, including hidden ones, for anything that names a role, a plan or a privilege.

Without a test account, steps 2 and 3 can still be done against the forms themselves. Say under coverage that the comparison used no real account.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Can a stranger tell which accounts exist? | Compare the answers as in the short pass, on sign-in, recovery and sign-up | The message, status, redirect or page differs in a way that separates "no such account" from "wrong password" |
| Does timing give it away? | Only when the answers are otherwise identical: five requests each way, compare the medians | The medians differ by a wide, repeatable margin. Timing alone is weak evidence, so say so and score it low |
| Can registration choose a role? | Read what the sign-up request sends. With a test account, read what the profile-update request accepts | A field that sets a role or privilege is accepted from the client. Verify it against the test account's own profile only, and record it under `ATHZ` |
| Is an email address verified before it counts? | With a test account, read what the application lets the account do before and after verification, from its own pages | Features that depend on the address (recovery, notifications to others) work before it is verified |
| Are usernames predictable? | Look at how the application names accounts in public pages and addresses | Account identifiers are sequential or derived from public data, and something else depends on their being secret |
| What roles exist? | Read the application's own pages, help text and scripts for role names and for the functions each role reaches | Not a finding by itself. It is the input to `wstg-authorization` |

## Verifying safely

- **Do not create accounts** unless the requester's instructions ask for the sign-up flow to be tested. A new account is a lasting change to someone's system. When they do ask, create one, name it so the owner can recognize it, and list it in `summary.md`.
- Never register, request recovery for, or probe an email address or username that could belong to a real person. Use the test account's own, or a random string under a domain reserved for examples.
- Never trigger recovery or verification messages to anyone but the test account. Each one lands in a real inbox.
- Showing that accounts can be enumerated takes one existing and one non-existing name. Do not go on to enumerate.

## Recording

- Category `IDNT`. Enumeration is usually `low`, or `medium` where the application's usernames are otherwise private. A role chosen by the client is `high`.
- The enumeration script sends both requests and prints the two answers' status and the line that differs. It never prints a real username other than the test account's.
- The fix names the behaviour to aim for: one message and one status for both cases, with the difference handled out of band, for example in the email that is or isn't sent.

## Stop

Stop when a test would send a message to a real person, create more than the one account the instructions asked for, or change any account but the test account.

## State under coverage

Say which flows exist and which were compared, whether a test account was available, and that provisioning by administrators and role definitions can only be read from outside, not verified, without an administrative account.
