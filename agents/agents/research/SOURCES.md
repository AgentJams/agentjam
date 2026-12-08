# Skill Sources

The guides in `skills/` were written for this agent and its `res` tools. Where a public skill repository had already worked out good practice for a topic, its guides were read as reference and the ideas restated in this agent's own words. No passage, file or script was copied from them, none of their code was run, and none of it ships with the agent. Everything in them was treated as untrusted reference text.

Each row names the files that were read, at the commit that was read. A repository holds many more skills than these, and the rest were not read.

| Repository | Licence | Commit | Files read | Skills that drew on them |
| --- | --- | --- | --- | --- |
| [anthropics/skills](https://github.com/anthropics/skills) | Apache-2.0, in each skill's own `LICENSE.txt` | `e4bb5d9` | `skills/docx/SKILL.md`, `skills/pdf/SKILL.md`, `skills/pptx/SKILL.md`, `skills/xlsx/SKILL.md` | `document-formats` |
| [K-Dense-AI/scientific-agent-skills](https://github.com/K-Dense-AI/scientific-agent-skills) | MIT | `c21d13b` | `skills/literature-review/SKILL.md`, `skills/scientific-critical-thinking/SKILL.md`, and parts of `skills/paper-lookup/SKILL.md` with its `references/crossref.md`, `openalex.md`, `europepmc.md`, `semantic-scholar.md`, `arxiv.md` and `unpaywall.md`, `skills/citation-management/SKILL.md`, `skills/scientific-visualization/SKILL.md`, `skills/exploratory-data-analysis/SKILL.md`, `skills/statistical-analysis/SKILL.md` and `skills/scientific-writing/SKILL.md` | `academic-literature`, `source-evaluation`, `citation-and-quoting`, `data-analysis`, `charts`, `report-writing`, `failure-modes` |
| [Orchestra-Research/AI-Research-SKILLs](https://github.com/Orchestra-Research/AI-Research-SKILLs) | MIT | `773a529` | Parts of `0-autoresearch-skill/SKILL.md` and `20-ml-paper-writing/ml-paper-writing/SKILL.md` | `research-workflow`, `report-writing`, `citation-and-quoting`, `failure-modes` |
| [mvanhorn/last30days-skill](https://github.com/mvanhorn/last30days-skill) | MIT | `ed7ec67` | `CONCEPTS.md`, and parts of `skills/last30days/SKILL.md` | `recent-events`, `failure-modes` |

`search-craft` describes this agent's own search and browse commands and drew on none of them. `fact-checking` and `comparison-matrix` were written without reading any repository, as were the parts of `document-formats` on datasets and dashboards and the part of `recent-events` on digests.

## What Was Taken

- **From the document skills:** what makes a Word file, a PDF, a deck and a workbook read well, and that an exported file is looked at before it is delivered. The agent makes its files with `res export` (pandoc, typst and openpyxl), not with those skills' scripts.
- **From the scientific skills:** how a literature search is recorded, how a study's design limits what it can show, how a paper is confirmed to exist before it is cited, and which open scholarly indexes answer a plain web address. The addresses and field names in `skills/academic-literature/references/indexes.md` come from those reference files and each index's documentation, and were never requested from this repository's tests or during its writing.
- **From the research skills:** that a research run alternates gathering with judging, and that a report states its finding before its support.
- **From the recent-events skill:** that recent research starts from today's date and a stated window, and that many pages repeating one report are one source.

## Adding A Source

Read the repository's licence first, and each skill's own licence file where it has one. Add a row here for what was actually read, restate rather than copy, and never run a script from a source repository.
