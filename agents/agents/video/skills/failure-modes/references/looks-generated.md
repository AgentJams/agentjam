# Work that looks generated

A viewer can't always say why a graphic looks cheap, but the reasons are few and they repeat. Each sign below comes with what a designer does instead.

## Layout

| Sign | Instead |
| --- | --- |
| Everything centred in the frame, on top of the speaker | Use the room the footage has. Left-align in the empty side; centre only what is truly the subject |
| Text small and timid, floating in space | Fewer words, much larger. A headline that fills the width it is given |
| Elements nearly aligned | A grid. Shared left edges, shared baselines, equal gaps |
| Uneven margins, things kissing the frame's edge | `var(--safe)` on every side, and the same gap between siblings |
| A card for everything: rounded box, border, shadow, glow | A card only when the footage behind is too busy. Often the text alone, with a scrim, is stronger |
| Everything the same size | Three clear levels: one big, a few medium, the rest small. Size contrast of at least 2 to 1 between levels |
| The frame filled edge to edge | Empty space is what makes the subject clear |

## Colour and type

| Sign | Instead |
| --- | --- |
| Colours that aren't the brand's: default blues and purples, grey text | Tokens only. Shades by transparency |
| The accent on everything | One accent element per frame |
| Gradients, glows, glass and drop shadows as decoration | Flat colour. An effect only where it solves a legibility problem |
| A system font, or three families | The two token fonts |
| Long sentences on screen | The speaker says the sentence. The screen shows its three most important words |
| Emoji as icons | A drawn shape in the palette, a number, or nothing |
| Title Case On Every Word, or inconsistent capitals | One convention for the video: sentence case, or all capitals for short display lines |

## Motion

| Sign | Instead |
| --- | --- |
| Everything fades in while sliding up a little | An entrance that suits the element: type rises from a mask, labels pop from their anchor, lines draw, surfaces wipe |
| The same duration and ease on everything | Small things fast, large things slower. One family of eases, used with intent |
| Elements arriving on a steady beat, unrelated to the voice | Land on the spoken word |
| Things that never stop moving: floating, pulsing, drifting | Arrive, then hold still |
| Bounce on everything | Overshoot for playful things only, and never on body text |
| No exits. Graphics vanish when the shot ends | A fast exit that finishes before the cut |
| A two-second entrance | Under 0.6 s. The viewer is waiting |
| Simultaneous motion everywhere | One thing at a time leads. Stagger the rest |

## Compositing

| Sign | Instead |
| --- | --- |
| Text across the face or the hands | Place with `kit.free`, and check three frames |
| A panel covering a shoulder | Keep clear of the body, or move the speaker over |
| Type behind the speaker that can't be read | Larger, fewer words, re-broken lines |
| Light text on a bright part of the footage | Move it, or add a scrim |
| Graphics that ignore the footage's mood: neon on a warm interview | Let the footage choose light or dark, quiet or loud |

## Editing

| Sign | Instead |
| --- | --- |
| A graphic on every sentence | Treat the three or four moments that matter. Leave the rest to the speaker |
| The same treatment every time | Vary: a title, then labels, then a cover, then a punch-in |
| Graphics that restate the obvious ("Hello!" as the speaker says hello) | Show what adds something: the structure, the number, the name |
| Covers that last too long | Back to the speaker within 3 to 8 seconds |
| Nothing for twenty seconds, then five graphics at once | Spread the moments across the video |

## The test

Look at a frame and ask: would a designer at the requester's company put this on their own channel? If the answer needs a "but", fix the "but".
