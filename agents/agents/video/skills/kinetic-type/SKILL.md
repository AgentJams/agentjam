---
name: kinetic-type
description: Type that moves with the voice. Sizing and setting type for video, splitting a line into words, landing each word as it is said, reveal styles, emphasis such as highlights, underlines and counting numbers, and captions. Read for titles, key phrases, quotes, stats and captions.
---

# Kinetic type

Type on video is read in a glance, by someone listening to a voice at the same time. It must be few words, large, and timed to that voice. Everything here is a default that a direction overrides: if the requester gives the words, the count, the size or the place, that is what the shot shows.

## Set the type before moving it

Get one still frame right first. Motion can't rescue type that is badly set.

- **Few words.** Three to seven per screen. A title is the phrase, not the sentence.
- **The words are the speaker's or the requester's.** A title given in the brief is used exactly, every word of it, all visible together once it has landed.
- **Large.** A headline's capital height is 4 to 9% of the frame's height, and a hero phrase spans 60 to 90% of the width it has. `kit.fit` sizes a line to its box.
- **Tight.** Display type takes `line-height` 0.95 to 1.1 and `letter-spacing` -0.01 to -0.03em. Uppercase takes a little positive spacing, 0.02 to 0.06em, unless it is very heavy. At these line-heights the tails of g, j, p, q and y hang below the line's own box, so a box that clips type (a mask, a wipe, a colour sweep) takes padding with an equal negative margin.
- **Two fonts.** `var(--font-display)` for headlines, `var(--font-body)` for everything else.
- **One accent.** The word that carries the meaning takes `var(--accent)`, and the rest take `var(--ink)`. Colouring every other word reads as decoration.
- **Break lines by sense.** "Stuck in the / Stone Age", never "Stuck in the Stone / Age". `text-wrap: balance` evens out wrapped lines; explicit line elements give exact control.
- **Readable over footage.** See `compositing` for scrims, shadows and where the speaker leaves room.

## Split, then land on the words

`kit.splitWords` turns a line into words that move separately, and `kit.landings` gives each one the moment it is said:

```js
const words = kit.splitWords(title);
const lands = kit.landings(WORDS, words.map((word) => word.textContent), { from: 0.3 });

words.forEach((word, index) => tl.fromTo(word, { yPercent: 115 }, { yPercent: 0, duration: 0.55, ease: "expo.out" }, lands[index]));
```

- Words the speaker says land as they are said. Words they don't say follow the previous one by the stagger.
- When the title paraphrases the speech, pass `landings` the spoken phrases that should trigger each word, and show the title's own words.
- When the whole title should arrive as one gesture (a name, a chapter heading), skip the words and use a short stagger from one moment: `kit.landings([], texts, { from: at, stagger: 0.07 })`.
- Split by **line** for calm, by **word** for most things, by **character** only for a single short word, since a long line arriving letter by letter takes too long to read.
- Whatever arrives stays until the group leaves. Words that vanish as the next ones arrive leave the viewer holding half a phrase, unless that is the style asked for, as in captions.

## Reveals

`references/reveals.md` has each as code: rise from a mask, blur in, per-character, grey-to-ink as spoken, slam, type on, and a word that swaps.

## Emphasis

`references/emphasis.md`: a highlighter band, a colour sweeping through the letters, an underline drawn on, a circle around a word, a number counting up.

## Captions

`references/captions.md`: group sizes for different energies, where captions sit, how the active word is marked, and how to caption a whole video with overlay shots.

## Starters

- `starters/word-title.html`: a kicker, a title that fits the room beside the speaker and rises word by word on the words, an accent rule, and a scrim for legibility.
- `starters/captions.html`: captions built from the shot's words, a few at a time, each word appearing as it is said with the current one in the accent colour.
