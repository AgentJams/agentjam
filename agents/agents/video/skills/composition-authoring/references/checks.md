# What `vid check` reports

`vid check <id>` prints one line per finding, `error:` or `warning:`, then a count. Errors block the render; warnings are worth a look and don't. It samples the shot at twelve evenly spaced times (or at `--at S,S`), so a problem that exists only between samples can pass. Look at frames too.

## The page

| Message | Cause | Fix |
| --- | --- | --- |
| `The root's data-duration is ... but the shot needs ...` | A root attribute was edited | Restore the value `vid new` wrote, shown in the message |
| `The timeline isn't registered as window.__timelines["<id>"]` | The registration line is missing or names another id | End the script with `window.__timelines["<id>"] = tl;` |
| `The page loads <file>, which doesn't exist beside it` | A `src` or `href` names a missing file | Create the file, fix the path, or run `vid matte <id>` when it is `cutout.webm` |
| `The page refers to a URL` | `http://` or `https://` somewhere in the page | Use a file under `studio/` or beside the page |
| `The page doesn't link tokens.css` (or `studio/fonts.css`) | A stylesheet link was removed | Put both links back in the head |
| `The page raised: ...` | A script error. Nothing after it ran, so the timeline is probably empty | Fix the error first; most other findings disappear with it. `Identifier 'top' has already been declared` means a top-level `const top`: rename it |
| `The page never became ready to seek` | The timeline was never registered, usually because of a script error or because it is built inside a promise | Build and register the timeline while the script first runs |

## Frame and speaker

| Message | Cause | Fix |
| --- | --- | --- |
| `"<text>" runs off the WxH frame (x .., y ..)` | Visible text is partly outside the frame | Shrink it with `kit.fit`, move it, or let it wrap. For type that is meant to run off the edge, add `data-bleed` to its element |
| `"<text>" is behind the speaker, who covers N% of it` | Text in a layer under the cutout is at least three quarters hidden | Move or enlarge it so the speaker crosses only part of it, or shorten the line. See `compositing` |
| `"<text>" loses Npx off the bottom of its letters: <element> clips to its own box (clip-path)` (or mask-image, background-clip: text) | An element that clips to its own edges holds type that reaches past them. At a display `line-height` the tails of g, j, p, q and y hang below the line's box, so a colour sweep or a wipe on the text leaves them out | Give that element the padding and the equal negative margin the message names, which grows its box without moving anything. Add `data-bleed` to type that is cropped on purpose |

Text counts only while it is visible: text at low opacity during an entrance isn't judged.

## Tokens

| Message | Cause | Fix |
| --- | --- | --- |
| `"<text>" is coloured #..., which isn't a design token` | A text colour outside the tokens, black and white | Use `var(--ink)`, `var(--accent)` or another token. For a softer shade, lower the opacity or mix the token with `transparent` |
| `The background of <element> is #..., which isn't a design token` (or border, gradient, fill, stroke) | A painted colour outside the tokens | The same. `color-mix(in srgb, var(--ink) 20%, transparent)` passes; `color-mix(in srgb, var(--ink), var(--surface))` makes a new colour and fails |
| `"<text>" is set in <font>, which isn't a font token` | A `font-family` not named by a token, or a token font that failed to apply | Use `var(--font-display)` or `var(--font-body)` |
| `tokens.css sets --font-... to <font>, a font the studio doesn't have` | A font that isn't installed | Choose from `vid fonts` |
| `tokens.css is missing the brief's <role> colour #...` | The theme's colour was dropped or altered in `tokens.css` | That file is the director's. Report it in your notes rather than changing the page to match |

Shadows aren't checked. Keep `text-shadow` and `box-shadow` black, at whatever opacity reads well.

## Expectations

`vid check <id> --expect "First|Second|Third"` requires every listed text to be fully visible at the same sampled moment: opaque, unclipped, in frame, and not hidden behind the speaker. `--expect "Title@2.5"` requires it at 2.5 s. Handing a shot in runs the expectations of its directions.

| Message | Cause | Fix |
| --- | --- | --- |
| `Expected all N texts together fully visible at any one sampled time, but "<text>" is never fully visible` | The text isn't on the page as written, or never reaches full opacity, or is clipped | Put the words on the page as the direction gives them. Matching ignores capitals, spacing and punctuation and reads the visible text in document order, so a line split into words still matches while its words are in order and all visible |
| `... "<text>" is fully visible only from A s to B s` | The texts are each shown, but never all at once | Hold the earlier ones until the last has landed |

## HyperFrames' own findings

Lines that start with `lint/`, `runtime/`, `layout/`, `contrast/` or `craft/` come from HyperFrames' checker, with its own advice attached.

- `lint/non_deterministic_code`: the page uses `Math.random()`. Use `kit.seeded`.
- `layout/text_box_overflow`: text is wider or taller than the box that holds it. Fit it or let it wrap. When the box is a mask the height of its line, pad it: `padding: 0.12em 0; margin: -0.12em 0`.
- `contrast/contrast_aa_failure` (warning): text is hard to read against what is behind it. Over footage, add a scrim or a shadow, or move it. See `compositing`.
- `craft/text_below_floor` (warning): text smaller than about 28 px on a 1080-pixel frame, too small for a phone.
- `craft/line_unread` (warning): a line is on screen too briefly to read. Captions that follow speech trip this and can ignore it.

## Warnings from vid

- `Nothing but footage is on screen at any sampled time`: expected for a shot that only moves the footage, such as a punch-in. Otherwise the graphics never appear: check the timeline's times.
