---
name: failure-modes
description: What goes wrong and how to fix it. Pages that render blank, frozen or different from their snapshots, check errors that won't clear, the ways an edit misses what the requester asked for, and the signs of work that looks generated. Read when stuck, and before handing in.
---

# Failure modes

Three kinds of failure, in the order they cost: the video doesn't show what was asked, the shot is broken, the shot is dull. Read the list for the kind you have.

## It doesn't show what was asked

These lose the requester's trust, and no polish makes up for them.

| Failure | Why it happens | Guard |
| --- | --- | --- |
| A title shows some of its words at a time, when the direction gave it as one title | Words were animated like captions, each replacing the last | Everything that lands stays until the group leaves. Hold all the words together for at least a second |
| Items that should be on screen together appear one after another and vanish | Each item was given its own entrance and exit | Arrive in sequence, hold together, leave together. Run `vid check <id> --expect "A\|B\|C"` |
| A brand colour is missing, or a different colour is used | The hex was typed from memory, or a default was left in | Colours come only from `tokens.css`. Read `brand-and-color` |
| Text is in front of the speaker when it was asked for behind | The shot was made as an overlay, or the text was put in `#front` | Behind needs a full shot with the cutout. Text goes in `#behind` |
| The words on screen differ from the ones given | Paraphrased, re-capitalised or "improved" | Copy the words exactly from the direction |
| A direction was dropped because it clashed with a default | A skill's rule of thumb was treated as a law | Directions outrank every default in these skills |
| A direction has no shot | The storyboard was never checked against the ledger | The storyboard's Coverage list has a line for every direction |

When a direction truly can't be met (the cutout fails, the words can't all fit), meet as much of it as possible, and say exactly what is missing in your notes. Never hand in silently short.

## The shot is broken

`references/rendering.md` has the full list with causes and fixes. The common ones:

| Symptom | Likely cause |
| --- | --- |
| The check says the page raised an error | A script error. Nothing after it ran. `const top`, a missing plugin script, a typo in a selector |
| Graphics never appear | The timeline isn't registered, or tweens were added after a promise or a timer |
| The snapshot is right and the render differs | Something depends on real time or randomness: a CSS animation, `Math.random()`, `Date.now()` |
| Text is the wrong size or overflows only sometimes | Measured before the fonts loaded. Use `kit.fit` or `kit.layout` |
| An element jumps at the start of its entrance | A CSS `transform` on the element GSAP animates, or a `to` tween with no stated start |
| An element is visible before its entrance | Its hidden state lives only in a later tween. Use `fromTo`, which sets the start at once |
| Footage is black or frozen | The `<video>` was tweened, or its attributes were changed. Animate a wrapper |
| A stroke shows a dot before it draws | Hidden with a zero-length dash. Use `kit.draw` |

## The shot is dull or looks generated

`references/looks-generated.md` lists the signs and what to do instead. The short version: everything centred, everything fading up, everything the same size, an accent on everything, and nothing timed to the voice.

## Before handing in

1. `vid check <id>` passes, with the directions' `--expect` if there are any.
2. You have looked at the entrance, the hold and the exit, at a size where the text can be read.
3. Every word the direction gave is on screen, spelled as given, all together at some moment.
4. Nothing crosses the speaker's face, and nothing touches the frame's edge by accident.
5. The last frames are clean: graphics have left, or are meant to stay.
6. Your notes say what the shot shows, and anything in the brief it doesn't do and why.
