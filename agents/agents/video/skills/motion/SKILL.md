---
name: motion
description: How things move. Durations and easing, entrances and exits, stagger and overlap, holds, moving the camera over footage, transitions into and out of full-frame graphics, and the habits that make motion look generated. Read for any shot that animates.
---

# Motion

Motion in an edit has one job: to make the viewer look at the right thing at the right moment. Every number below is a starting point. A direction, or the motion language the director set for the video, replaces it.

## Durations

| Move | Seconds |
| --- | --- |
| A word, label or small element arriving | 0.3 to 0.6 |
| A panel or a full-frame surface arriving | 0.45 to 0.7 |
| An exit | 0.2 to 0.35, about half its entrance |
| A camera punch-in | 0.3 to 0.4 |
| A slow camera push or drift | the length of the hold |
| A stroke drawing on | 0.4 to 0.7 for an edge, 0.8 to 1.2 for a chart line |
| A number counting up | 1.2 to 1.6, then hold |

Quick is better than slow. A viewer watching a speaker can't wait a full second for a title to finish arriving.

## Easing

- **Arrivals decelerate.** `expo.out` and `power4.out` for type and anything that should feel decisive; `power3.out` for panels; `power2.out` for fades.
- **Exits accelerate.** `power2.in` or `power3.in`. Something leaving gets out of the way.
- **Moves that start and stop on screen do both.** `power2.inOut` or `power3.inOut` for camera moves, wipes and colour changes.
- **Overshoot is a personality.** `back.out(1.4)` to `back.out(1.7)` for things that pop: labels, badges, nodes. Not for body text, and not in a calm or premium video.
- `linear` only for things that are mechanical: a progress bar, a steady drift.

Choose one family for arrivals and use it across the shot. Mixed easing reads as several designers.

## Order and overlap

- Stagger a group instead of moving it at once. Start the next element when the previous is 30 to 50% done: words 0.06 to 0.12 s apart, list items 0.04 to 0.08 s, cards 0.1 to 0.15 s.
- A whole group should finish arriving within about 0.8 s, unless each item waits for its spoken word.
- When the speaker lists things, each item lands on its word, however far apart those are. Speech sets the rhythm, and the stagger is only the fallback (`kit.landings` does both).
- Lead structure, land facts: a panel or a surface may arrive a few frames before the word that explains it. A number or a name lands on the word. A punchline waits for it.
- Exits go together and fast. A staggered exit looks like the entrance in reverse and wastes the viewer's time.

## Holds

Text needs about 0.5 s plus 0.3 s a word to be read, and a shot's last line at least 2 s. Once something has landed, it stays still. A title that keeps drifting, pulsing or breathing after it arrives fights the speaker for attention.

## What makes motion look generated

- Everything fades in while sliding up 20 pixels. Give each kind of element its own entrance, and make the entrance say something about the element: type rises from a baseline, a label pops from its anchor, a line draws from its source.
- Every element uses the same duration and the same ease.
- Loops that never rest: floating, breathing, pulsing glows, slow creeping scale on text.
- Bounce on things that should be serious.
- Motion that ignores the voice: elements arriving on a fixed beat while the speaker is mid-word.
- Exits forgotten: graphics that are cut off when the shot ends rather than leaving.

## References and starter

- `references/entrances-and-exits.md`: tested recipes for the common moves, as GSAP calls.
- `references/camera.md`: punch-ins, pushes, moving the speaker aside to make room, and shake-free handheld energy.
- `references/transitions.md`: getting into and out of a full-frame graphic.
- `references/choreography.md`: building a sequence for a whole shot, and a motion language for a whole video.
- `starters/punch-in.html`: a camera punch on a spoken phrase, centred on the face.
