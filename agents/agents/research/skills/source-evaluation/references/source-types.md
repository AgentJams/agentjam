# What each kind of source can carry

| Source | Trust it for | Be careful with |
| --- | --- | --- |
| Statute, regulation, court ruling | What the law says and what was decided | How it is applied in practice, and whether it has since been amended or overturned |
| Regulatory filing, audited annual report | Reported figures, risks the company had to disclose, dates | Forward-looking statements, and figures the company defines for itself ("adjusted") |
| Official statistics | The measured quantity as defined, for the stated period | Later revisions, changes of definition between years, and comparisons across countries with different methods |
| Peer-reviewed paper | What was done and what was observed | The discussion section's reach, a single unrepeated result, and anything the abstract claims that the results don't show |
| Systematic review, meta-analysis | The weight of evidence on a narrow question | Its search date, and whether the pooled studies are comparable |
| Preprint | An early look at a result | It hasn't been reviewed, and the published version may differ |
| Company press release, blog, documentation | What the company says, announces or promises, and how its own product works | Claims about competitors, market size and its own performance |
| Earnings call transcript | Management's words and their stated reasons | Whether the reasons are the whole story |
| Major news outlet | That an event happened, who said what, and the timeline | Technical detail, figures given without a source, and early reports of a developing story |
| Trade press, analyst note | Industry context and informed opinion | Sponsored content, and estimates presented as measurements |
| Think tank, advocacy group, industry association | The argument one side makes, and data they collected | Framing and selection. Check who funds it |
| Encyclopedia, explainer | Orientation, and leads to primary sources through its references | Citing it for the fact itself. Follow its references instead |
| Forum, social post, review site | That someone said or experienced something, and what a community is talking about | Generalising from it. One post is one person |
| The subject's own account or post | What they said, in their own words, on that date | Whether it is true |
| Search excerpt | Finding the page | Anything. Fetch the page and quote that |

## Dates to record

- **Published**: when the source was written. `res` saves it when the page says.
- **Period covered**: the quarter, year or event the content is about. This is the one that has to match the row.
- **Read**: when `res` saved it. A page may change later, which is why the saved text is what gets cited.

## Checking a source that looks too convenient

1. Open it and find the passage: `grep -n -i "<term>" sources/s3.md`.
2. Read the paragraphs around it. Look for "excluding", "adjusted", "estimated", "up to", "as much as", and for a footnote.
3. Find who it cites, and fetch that.
4. Search for the same fact from a source with the opposite interest.
