# Writing slides.md

`res export --to pptx` makes `out/slides.pptx` from `slides.md` in the project directory.

## The format

```markdown
# Acme in fiscal 2025

## Revenue grew 12%, to $4.2 billion

- Fiscal 2025 revenue was $4.2 billion[^q7]
- Up from $3.8 billion a year earlier[^q8]
- Growth came mostly from the services segment[^q11]

::: notes
The filing gives revenue to the nearest million. Mention that fiscal 2025 ended in September.
:::

## Revenue by year

![](charts/acme.png)

## Headcount fell 4% over the same year

| Year end | Employees |
| --- | --- |
| 2024 | 4,100 |
| 2025 | 3,936 |

## What we couldn't establish

- Segment margins: the filing doesn't report them
```

| Markdown | Becomes |
| --- | --- |
| `# Title` at the top | The opening slide. A later `#` starts a section with its own divider slide |
| `## Heading` | A new slide with that title |
| Bullets, a pipe table, or one image under a heading | The slide's body |
| `::: notes` ... `:::` | Speaker notes, which don't show on the slide |
| `[^qN]` | A numbered mark on the slide. The quotes are collected on a last "Notes" slide, after a "Sources" slide |

Put one kind of content on a slide: bullets, or a chart, or a table. An image with bullets beside it needs columns:

```markdown
## Revenue grew 12%

:::: columns
::: column
- $4.2 billion in fiscal 2025[^q7]
- The third year of growth
:::
::: column
![](charts/acme.png)
:::
::::
```

## The deck's shape

1. **Title**: the subject and the period.
2. **The answer**: the finding the requester most needs, on one slide.
3. **One slide per finding**, most important first. Three to seven of them.
4. **What couldn't be established**, when there are gaps.
5. Sources and quotes are added for you at the end.

A reader should get the whole argument from the slide headings alone, read in order. Write the headings first, as sentences that state findings ("Revenue grew 12%, to $4.2 billion"), not as topics ("Revenue"). Then fill each slide with only what supports its heading.

## How much goes on a slide

- One message per slide. A second message is a second slide.
- At most five bullets, each at most about a dozen words. A slide over 60 words is a paragraph in disguise.
- One chart per slide, with the finding in the heading above it.
- Tables of at most four columns and six rows. Bigger tables belong in the workbook.
- Detail a presenter would say goes in `::: notes`, not on the slide.

A deck read without a presenter can carry a little more text. A deck presented live should carry less.

## Cutting the report down

- Keep the figures, drop the method. The method is in the report.
- Keep one example, drop the others.
- Keep the caveat that changes a decision, drop the ones that don't.
- Every figure on a slide keeps its `[^qN]`.

## Check

```bash
res export --to pptx
python ../skills/document-formats/scripts/preview.py out/slides.pptx
```

The preview lists each slide's title, word count and pictures, and marks an untitled or overfull slide with `!`. Fix `slides.md` and export again.
