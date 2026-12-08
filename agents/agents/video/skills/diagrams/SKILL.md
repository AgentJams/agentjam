---
name: diagrams
description: Explaining with shapes. Labels placed around the speaker, flows, comparisons, lists, charts and numbers, built in HTML and SVG, laid out on a grid, revealed in step with the voice, and held on screen together when the direction asks. Read for any shot that shows structure, a set of items or data.
---

# Diagrams

A diagram earns its place when it shows a relationship the voice can only describe: these things belong together, this leads to that, this is bigger than that. These are defaults. When a direction says what is shown, how many, or that they are all on screen at once, the diagram does exactly that.

## Decide the shape first

| The speaker is | Show | Starter |
| --- | --- | --- |
| Naming several things: tools, features, names | A field of labels around them | `diagrams/label-field` |
| Describing steps or cause and effect | A flow: nodes joined by arrows | `diagrams/flow` |
| Comparing amounts | Bars, or one big number | `diagrams/bars` |
| Comparing two options | Two columns, side by side | `references/layouts.md` |
| Describing parts of a whole | A ring, a stack, or nested boxes | `references/layouts.md` |
| Describing change over time | A line, or a timeline | `references/charts.md` |

Then decide where it lives: beside the speaker as an overlay when it is small and they should stay in view, or covering the frame when it needs the space.

## Count, then lay out

Know how many items there are and how long the longest one is before choosing sizes. Layout that works for three short labels fails for seven long ones.

- **All items the direction lists are on the page**, spelled as given. If a direction says they appear together, every one is visible at the same moment and stays until the group leaves. Arrive in sequence, hold together.
- **Lay out for the full set**, then animate. Every item has its final place from the first frame, visible or not, so nothing shifts when a later item arrives.
- **One size for one kind of thing.** Fit every label, then give them all the smallest fitted size (`kit.layout` with `kit.fit`).
- **Use a grid.** Twelve columns inside the safe margin, an 8-pixel spacing unit, equal gaps. Align to the frame and to each other.
- **Around the speaker**, `kit.slots(count, FACE, frame)` returns a place for each item beside them, in two columns that follow their outline.
- **Limits.** About seven items read at once. Past that, group them under headings, or show them in two waves if the direction allows.

`references/layouts.md` has the layouts as code.

## Draw it well

- **Shapes from the tokens.** Fills in the surface colour or a transparent tint of the ink, strokes in ink or accent, and the accent reserved for what matters. See `brand-and-color`.
- **One stroke width and one corner radius** across the diagram. 4 to 6 px strokes on a 1080-pixel frame, with round caps and joins.
- **Text inside shapes** is body font, 34 px or larger, with padding of at least half its size.
- **Edges are SVG paths** drawn from one node's edge to the next's, with an arrowhead when direction matters. `references/svg.md` covers paths, arrowheads, curves and hand-drawn strokes.
- **Flat beats fancy.** No gradients, glows or 3D unless the brand calls for them.

## Reveal it in step with the voice

- Build in the order the speaker explains: each node as it is named, each edge just before the node it leads to. `kit.landings(WORDS, names)` gives the times.
- Give each step about half a second before the next when nothing is said to pace it.
- **Lead the eye.** The newest element is at full strength, and the ones before it can rest at about 0.35 opacity while it is the subject. Bring everything back to full strength for the final hold, so the viewer sees the whole.
- Nodes pop (`scale` 0.8 to 1, `back.out(1.5)`), edges draw (`kit.draw`, 0.4 to 0.7 s), bars grow from their baseline, numbers count up.
- Hold the finished diagram at least a second and a half, and take it away as one.

## Starters

- `starters/label-field.html`: any number of labels in the room around the speaker, each popping in on its word, all holding together.
- `starters/flow.html`: a full-frame flow of nodes joined by arrows that draw on, each step highlighted as it arrives, wiping in and out.
- `starters/bars.html`: a bar chart in a panel beside the speaker, with bars growing and values counting up.
