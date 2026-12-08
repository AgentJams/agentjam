---
name: compositing
description: Making graphics and footage look like one picture. Putting type and shapes behind the speaker, treated footage (blur, dim, tint) with the speaker kept sharp, legibility over moving footage, placing things in the room the speaker leaves, and keeping edges clean. Read for any shot that layers with the speaker.
---

# Compositing

A graphic looks composited when it obeys the picture it is in: it sits in space the footage really has, it is lit and coloured to belong, and it is in front of or behind the speaker on purpose. These are defaults. A direction that says where something goes, or what goes behind the speaker, wins.

## The stack

```
#front    z 30   in front of everything: labels, panels, captions
#subject  z 20   cutout.webm, the speaker alone, with transparency
#behind   z 10   between the speaker and their background: big type, shapes, a dim or a colour wash
#plate    z 0    the footage
```

The cutout is the same frames as the plate with everything but the speaker transparent, so with nothing in `#behind` the picture is unchanged. Whatever you put in `#behind` appears to be in the room, behind them.

- `vid new` cuts the speaker out when the starter layers `cutout.webm`. For a page made from another starter, `vid matte <id>` makes it. It prints how much of the frame the speaker covers and where their outline is.
- The plate and the cutout must stay exactly aligned. If one moves or scales, both do, inside one wrapper.
- The cutout element carries `data-layout-allow-occlusion`, which tells the checker that covering what is behind it is the point.

## Type behind the speaker

`references/behind-the-speaker.md` has the full method. The essentials:

- **Large and few.** One to five words, in the display font, heavy, sized so the line spans most of the frame. Thin or small type disappears behind a person.
- **Partly covered, never mostly.** A word reads best when the speaker hides between a sixth and a half of it. Less and it looks pasted on beside them; more and it can't be read. `vid check` refuses text that is three quarters hidden.
- **Every word the direction gives is visible at once**, once the last has landed. If the speaker would hide a word, change the size, the line breaks or the position until they don't.
- **Dim what is behind the type.** A wash of the surface colour over the plate, under the type, separates type from background and makes the speaker stand forward.
- Look at three frames at least: the speaker moves, and a gesture can cover a word that was clear a second earlier.

## Treated footage

`vid plate <id> --name <name>` makes `plate-<name>.mp4`, a treated copy of the shot's footage to use as the footage `<video>`'s `src`. `references/plates.md` has recipes.

```bash
vid plate <id> --name soft --blur 24 --dim 0.35 --subject
```

- `--blur` (pixels), `--dim` and `--desaturate` (0 to 1), and `--tint "#101418:0.4"` treat the frames. `--subject` puts the sharp speaker back over the treated background, so only the room goes soft.
- A blurred plate made without `--subject` holds the room alone, with the speaker left out. It belongs under the cutout, with whatever goes behind the speaker between the two.
- Use it rather than CSS `filter` on video, which the renderer can't apply reliably.
- To change treatment partway through a shot, stack two footage videos and fade the top one's wrapper.

## Legibility over footage

Footage moves and changes brightness, so type over it needs help. `references/legibility.md` covers scrims, shadows, panels and where to sit type. In short: put type over the calmest, darkest or most even part of the frame, give it a scrim or a panel when that isn't enough, and keep it off the face and hands.

## Room

`kit.free(FACE, frame)` returns the empty areas beside and above the speaker, and `kit.slots` places several items in them. The face box is where the face stays over the whole shot, so it is already widened by their movement. Shoulders and gestures reach further: pass `body: true`, and look at frames.

When there isn't room, make some (`motion/references/camera.md`, "Making room"), shrink the graphic, or cover the frame instead.

## Starter

`starters/title-behind.html`: a two-line title behind the speaker, sized to the frame and centred on the head, each word blurring in as it is said, over a dimmed background.
