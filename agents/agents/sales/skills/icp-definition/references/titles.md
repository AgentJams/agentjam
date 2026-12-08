# Titles and seniority

## How the scorer reads a title

`leads score` compares each lead's title with every entry of `titles` and keeps the best match.

| Match | Example for the target "Head of Support" | Share of the 40 points |
| --- | --- | --- |
| exact | "Head of Support, EMEA" | all |
| all words | "Head of Customer Support and Success" | three quarters |
| partial | "Director of Support" (half the words, including the job itself) | two fifths |
| none | "Head of Sales" (only the rank matches) | none |

Small words ("of", "and", "the") are ignored, "Vice President" and "VP" are the same word, and so are "Sr" and "Senior". A match on rank words alone never counts, which is why "Head of Sales" earns nothing against "Head of Support".

## How the scorer reads seniority

| Level | Read from a title that says |
| --- | --- |
| `vp` | VP, SVP, EVP, Vice President, Head |
| `c_level` | Chief, CEO, CTO, CFO, COO, CMO, CRO, CIO, CISO, CPO, Founder, Owner, President, Managing Director, Managing Partner, General Manager |
| `director` | Director |
| `manager` | Manager, Lead, Principal, Supervisor |
| `ic` | anything else |

The table is read top to bottom and the first hit wins, so "Vice President" is `vp` and not `c_level`. A lead one level away from a wanted level gets half the seniority points.

Check the edges after scoring: a "Lead Generation Specialist" reads as `manager` and a "Chief of Staff" as `c_level`. `leads sql "select title, seniority from scored where seniority = 'c_level'"` shows them.

## Variants by function

List the variants people really use. These are starting points, not a complete set.

| Function | Titles that mean the same seat |
| --- | --- |
| Sales | VP of Sales, Head of Sales, Chief Revenue Officer, Sales Director, VP Revenue |
| Revenue operations | Head of RevOps, Director of Revenue Operations, VP Sales Operations, Head of GTM Operations |
| Marketing | VP of Marketing, Head of Marketing, CMO, Director of Demand Generation, Head of Growth |
| Customer support | Head of Support, VP Customer Support, Director of Customer Experience, Head of Customer Care |
| Customer success | VP Customer Success, Head of Customer Success, Chief Customer Officer, Director of Account Management |
| Engineering | VP of Engineering, Head of Engineering, CTO, Director of Engineering, Engineering Manager |
| Data | Head of Data, Director of Analytics, VP Data, Head of Business Intelligence |
| Finance | CFO, VP Finance, Head of Finance, Controller, Director of FP&A |
| People | Head of People, VP People, Chief People Officer, HR Director, Head of Talent |
| IT and security | CIO, Head of IT, Director of IT, CISO, Head of Security |
| Operations | COO, VP Operations, Head of Operations, Director of Operations |

At small companies add "Founder", "Co-Founder" and "CEO" to whichever function is being bought for, since the founder still owns it.
