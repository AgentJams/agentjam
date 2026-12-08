---
name: composition-authoring
description: How to write a shot's page so it renders correctly. The page's structure and layers, the one timeline, the kit helpers for timing to words and fitting type, the libraries on hand, and the check, look and fix loop. Read before writing any shot.
---

# Composition authoring

A shot is one HTML page, `shots/<id>/index.html`. HyperFrames opens it in headless Chrome, seeks its timeline to each frame's time, and photographs it. Nothing plays in real time, which is why everything on the page must be a function of the timeline's time and nothing else.

## The page

Start from the page `vid new` wrote. The base starter is the whole contract in miniature:

```html
<link rel="stylesheet" href="studio/fonts.css" />
<link rel="stylesheet" href="tokens.css" />
<script src="studio/gsap/gsap.min.js"></script>
<script src="kit.js"></script>
...
<div id="root" data-composition-id="<id>" data-start="0" data-duration="<seconds>" data-width="<w>" data-height="<h>">
  <video id="plate" class="clip footage" src="plate.mp4" data-start="0" data-duration="<seconds>" data-media-start="0" data-track-index="0" muted playsinline></video>
  <div id="front" class="layer"></div>
</div>
<script>
  window.__timelines = window.__timelines || {};

  const WORDS = [...];   // the words said during the shot, timed from its start
  const FACE = {...};    // the box the speaker's face stays within, or null
  const tl = gsap.timeline({ paused: true });

  // build elements and tweens here

  window.__timelines["<id>"] = tl;
</script>
```

Keep the root's attributes, the footage element and the two stylesheets exactly as they are. Put graphics in the layers and tweens on `tl`. `references/contract.md` has every rule the renderer holds a page to.

## Layers

Order is by `z-index`, never by position in the file.

| Layer | z-index | Holds |
| --- | --- | --- |
| `#plate` | 0 | The footage |
| `#behind` | 10 | Whatever sits between the speaker and their background |
| `#subject` | 20 | `cutout.webm`, the speaker with transparency, exactly over the plate |
| `#front` | 30 | Whatever sits in front of the speaker |

`#behind` and `#subject` exist in starters made for it (`composition-authoring/behind-subject`, `compositing/title-behind`). For another page, run `vid matte <id>` and add the two layers as that starter has them.

In an overlay shot (`vid new --overlay`) only the graphics are rendered, over transparency. The footage element is there so snapshots show the graphics in place, and nothing can go behind the speaker.

## The timeline

- One timeline, paused, registered under the shot's id after its tweens are added.
- Place every tween at an absolute time: `tl.fromTo(target, { from }, { to, duration, ease }, at)`. `fromTo` states both ends, so the frame is right whichever way the renderer seeks.
- Times come from the words. `WORDS` holds `{ word, start, end }` for each word said in the shot, and `kit.spoken(WORDS, "a phrase")` finds when a phrase is said.
- Animate `opacity` and transforms (`x`, `y`, `scale`, `rotation`, `xPercent`, `yPercent`), `clipPath`, `filter` and SVG stroke properties. Don't animate `left`, `top`, `width` or `height`.

## kit.js

Helpers every starter loads, for the things that are easy to get subtly wrong. `references/kit.md` documents each one.

| Helper | Does |
| --- | --- |
| `kit.spoken(WORDS, phrase)` | Finds when a phrase is said |
| `kit.landings(WORDS, texts, options)` | Chooses when each piece of on-screen text lands: on its word if it is said, staggered after the previous one if not |
| `kit.splitWords(element)` | Splits a line into words that can each move, each in a clipping wrapper |
| `kit.fit(element, box)` | Sets the largest font size at which text fits a box |
| `kit.layout(arrange)` | Runs layout code now and again once fonts have loaded |
| `kit.free(FACE, frame)` and `kit.slots(count, FACE, frame)` | Find the room beside the speaker, and places in it for a number of items |
| `kit.box(element)` | Measures where an element is laid out, ignoring transforms |
| `kit.token(name)` | Reads a design token's value |
| `kit.draw(tl, paths, options)` and `kit.countUp(tl, element, options)` | Draw SVG strokes on, and count a number up |
| `kit.seeded(seed)` | Random numbers that repeat on every load |

## Check, look, fix

```bash
vid check <id> && vid snap <id> --at 0.4,1.2,2.6
```

- `vid check` runs in seconds and renders nothing. It reports contract breaks, text that leaves the frame or hides behind the speaker, letters cut by a box that clips them, colours and fonts that aren't tokens, and whether the directions' texts are all visible together. `references/checks.md` explains each message and its fix.
- `vid snap` photographs chosen moments and shows you the sheet. Choose the moments that can go wrong: the middle of an entrance, the full hold, the last frame before the exit. `--frames 6` spreads frames evenly instead.
- `vid probe <id> --at 1.2` prints each text's box, colour, font and visibility when a frame is too small to judge by eye.
- Look at frames after every meaningful change. A page that passes its check can still be ugly.

## Libraries

GSAP with every plugin, Anime.js, D3 and Rough.js are under `studio/`, loaded with a script tag. `references/libraries.md` says which to use for what. Nothing can be loaded from the network.

## Starters

Each skill's `starters/` holds pages that already pass the check. `vid new <id> --start S --end E --starter <skill>/<name> --force` replaces a shot's page with one. Read a starter with `readSkill` before choosing it, and treat it as a first draft to redesign, keeping its structure and replacing its content, sizes and motion with what the brief asks for.
