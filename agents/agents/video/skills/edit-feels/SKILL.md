---
name: edit-feels
description: Turning a feel the requester names, such as minimal, bold, playful, cinematic, corporate or documentary, into concrete choices of fonts, colour use, motion, treatments, camera moves, transitions, captions and cutting rhythm. Read when deciding the look and the motion language for the whole video.
---

# Edit feels

A feel is a set of choices that agree with each other. Pick the one closest to the requester's words (`brief.json` keeps their tone and pace), adjust it to what they said, and write the result as the motion language at the top of `storyboard.md`. A direction always wins over a feel: if they asked for a calm video and one loud title, make that title loud.

When they named no feel, read one from the footage and the subject. A founder at a desk talking about their product is clean and modern. A creator talking to camera with energy is bold. If nothing suggests otherwise, use clean and modern.

## The feels at a glance

| Feel | Asked for as | Type | Motion | Camera | Cutting |
| --- | --- | --- | --- | --- | --- |
| Clean and modern | minimal, sleek, premium, Apple-like, upscale | A neutral sans, large, lots of space | Short, decisive, no overshoot | Slow pushes, rare punch-ins | Unhurried |
| Bold and energetic | punchy, high-energy, social, viral, MrBeast-like | Heavy condensed capitals, huge | Fast, snappy, overshoot and slams | Frequent punch-ins | Tight, every pause cut |
| Playful | fun, whimsical, friendly, quirky | Rounded or quirky, mixed sizes | Bouncy, things pop and wiggle once | Punch-ins on jokes | Lively |
| Cinematic | calm, moody, film-like, elegant | A refined serif or light sans, small and wide-spaced | Slow fades and long eases | Slow drift, no punches | Long takes |
| Corporate and clear | professional, trustworthy, explainer, business | A familiar sans, medium sizes | Smooth and even | Almost none | Even |
| Editorial and documentary | journalistic, thoughtful, magazine | Serif headlines with a sans, or mono labels | Restrained, type-led | Slow pushes | Measured |
| Tech and developer | technical, hacker, product demo | A grotesque with mono labels | Precise, quick, mechanical | Punch-ins on details | Brisk |

`references/recipes.md` gives each feel in full: fonts, colour, the eases and durations to write into the storyboard, entrances and exits, which treatments to favour, transitions, captions, and cutting.

## Writing the motion language

Three or four lines at the top of `storyboard.md`, concrete enough that two builders would make the same choices:

```
Feel: bold and energetic.
Type: display in capitals, as large as the room allows; one accent word per title.
Motion: arrivals 0.3 s on expo.out, labels pop with back.out(1.6); exits 0.2 s on power2.in, together.
Graphics enter from their own edge or scale from their anchor; nothing fades in place.
```

Name the eases and the durations. "Snappy" means different things to different builders, and `expo.out` at 0.3 s means one thing.

## Mixing and adjusting

- A requester's own words adjust the nearest feel: "minimal but warm" is clean and modern with a warm serif and softer eases.
- The pace they ask for moves durations and cutting, and leaves the rest: "fast-paced" in a corporate video shortens holds and tightens cuts, and keeps the smooth eases.
- One feel for the whole video. A change of feel partway reads as a different video, unless a direction asks for a section to stand apart.
- A feel never overrides the brand. Fonts and colours the requester gave stay as given, and the feel decides how they are used.
