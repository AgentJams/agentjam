---
name: editing-workflow
description: How the director runs an edit from footage to finished video. Reading the brief and the footage, choosing a treatment for each moment, pacing, writing the storyboard and the shot briefs, reviewing what comes back, and finishing on time. Read first.
---

# Editing workflow

An edit is a small production: understand what was asked, decide what the viewer sees at each moment, hand each shot to a builder with a brief they can't misread, look at what comes back, and deliver. Everything below is a default. A direction from the requester replaces any of it.

## 1. Understand before deciding

- Read `brief.json` whole. Each direction is a promise to the requester, and the edit is judged on them one at a time.
- `vid words` shows what is said and when. `vid strip base --frames 12` shows what the footage looks like: where the speaker sits in frame, how much empty room there is beside them, how bright the background is. Layout decisions depend on that room.
- Find the footage's problems now: retakes, long silences, a false start. `footage-tools` covers finding and cutting them. Cut before anything else, because every later time is in seconds of the cut footage.

## 2. Decide the look once

Complete `tokens.css` before any shot exists (see `brand-and-color`). Then decide the motion language for the whole video in three or four lines of `storyboard.md`: the feel, one easing family, how fast things move, and how graphics enter and leave. Every builder reads those lines, and they are what makes ten shots built by ten builders feel like one video. `edit-feels` turns a feel the requester named into those choices.

## 3. Choose a treatment for every moment

Walk the words from start to end and give each stretch one of four treatments. `references/treatments.md` says when each one fits and which starter begins it.

- **Speaker alone**: untouched footage. It needs no shot at all.
- **Overlay**: graphics over the speaker, who stays visible. Titles, labels, lower thirds, captions, a side panel.
- **Behind the speaker**: type or shapes between the speaker and their background.
- **Cover**: a full-frame graphic that replaces the picture while the voice carries on. Diagrams, charts, big statements.

Pacing defaults for a talking head:

- Open and close on the speaker's face. Viewers trust a person before a graphic.
- Something should change on screen at least every 8 seconds or so: a graphic arrives, the framing punches in, a cover takes over.
- A cover runs 3 to 8 seconds, and two covers don't sit back to back without the speaker between them.
- A graphic appears when the speaker says the thing it shows, and leaves before the subject changes.
- Text on screen uses the speaker's own words and numbers. Don't invent claims they didn't make.
- Leave some moments plain. Emphasis everywhere is emphasis nowhere.

## 4. Write the storyboard, then the briefs

`references/storyboard.md` gives the format. Check it against the ledger line by line before making shots: every direction is carried by a shot or by a whole-video treatment, and no shot contradicts a direction.

Make all the shots with `vid new` in one bash call, each from the starter closest to what it will be. Then call `buildShots` once with every shot. `references/shot-briefs.md` shows what a brief must contain. A builder sees only its brief, its directions, the words, the tokens and the page.

## 5. Review like a stranger

Look at every shot that came back (`vid snap <id> --frames 6`), then at the whole (`vid assemble --draft --skip-unrendered && vid strip draft --frames 16`). `references/review.md` covers what to look for and how to send a shot back. Send back only what misses a direction or looks broken. Taste-level polish comes after every direction is met, and only if the clock allows.

## 6. Finish

When the requester asks for clips, such as a vertical teaser, list them in `clips.json` before making shots, since a clip of another shape changes where graphics can sit. `references/clips.md` covers clips and the shots made for one clip alone.

Add what spans the video (captions, sound), then call `finish`. It assembles the video, measures it, and puts it before a reviewer who has seen nothing but the finished frames and the requester's words. The reviewer judges each direction from a strip of frames across its moment, so a direction is met only if a stranger can see it there.

- A refusal lists each direction that isn't met with what the reviewer saw. Look at the same frames (`vid strip final --from S --to E --frames 6`) before deciding what to change, then send the shots back in one `buildShots` call.
- A verdict stands until its shot changes, so a direction that passed isn't judged again unless you touch it.
- If time is nearly up, finish with what works and name in `unmet` each direction the video doesn't meet, with the reason. A delivered video with one honest gap beats no video.

## 7. After delivery

The project goes out with the video, and a later request to change the edit opens it again instead of starting over. `references/changes.md` covers changing a delivered edit, and asking the requester a question when the edit lets you.
