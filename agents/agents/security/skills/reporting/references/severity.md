# Scoring severity

Severity tells the owner what to fix first. Score what was demonstrated, under the conditions it was demonstrated in.

## CVSS 3.1 base metrics, as they apply to a website

| Metric | Choose | When |
| --- | --- | --- |
| Attack vector (AV) | N | Almost always: the weakness is reached over the network |
| Attack complexity (AC) | L | The demonstration works every time |
|  | H | It depends on something outside the tester's control: a race, a guess, a particular configuration |
| Privileges required (PR) | N | Shown while signed out |
|  | L | Needed an ordinary account, such as the test account |
|  | H | Needed an administrative account |
| User interaction (UI) | N | Nobody else has to do anything |
|  | R | Someone must open a link, a page or a file |
| Scope (S) | U | The effect stays within the website |
|  | C | The effect lands somewhere else, most often a visitor's browser |
| Confidentiality (C) | H | Other people's private data, or credentials, were readable |
|  | L | Some information was readable that shouldn't be, of limited use |
|  | N | Nothing was disclosed |
| Integrity (I) | H | Data that matters could be changed |
|  | L | Something could be changed, with limited effect |
|  | N | Nothing could be changed |
| Availability (A) | N | Almost always. An authorized test never demonstrates an availability effect |

## Typical vectors

These are starting points. Adjust each metric to what was actually shown.

| Finding | Vector | Rating |
| --- | --- | --- |
| A page can be framed by another site | `CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:N/I:L/A:N` | Medium |
| A harmless marker is reflected unencoded into a page | `CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N` | Medium |
| Any signed-in account can read another's record | `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N` | Medium |
| A signed-out visitor can read private records | `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N` | High |
| A session cookie is sent without the Secure attribute | `CVSS:3.1/AV:N/AC:H/PR:N/UI:R/S:U/C:L/I:N/A:N` | Low |

## When to use a plain severity instead

`--severity` is for what CVSS has no vector for:

- `informational`: an observation with no direct security consequence, such as a version number in a header or a functional bug in a page
- `low`: a missing hardening measure that makes another weakness worse but is not one itself, such as an absent `Referrer-Policy`
- `medium` and above: only with a sentence in the summary saying why CVSS doesn't fit

## Mistakes that inflate a score

- Scoring the worst case that could follow, when only the first step was shown.
- Setting user interaction to none for a weakness that needs a victim to follow a link.
- Setting confidentiality to high for a disclosure of something already public.
- Scoring a missing header as if it were the weakness it would have softened.
- Claiming an availability effect. The rules of engagement forbid demonstrating one, so it can't have been shown.
