# Reviewing

A shot that passes its check has no measurable fault. Whether it is good is a question for your eyes.

## Looking

- `vid snap <id> --frames 6` shows a shot from entrance to exit. `vid snap <id> --at 0.4,1.1` shows chosen moments at a larger size.
- `vid assemble --draft --skip-unrendered` then `vid strip draft --frames 16` shows the whole video. `vid strip draft --from S --to E --frames 8` looks closer at a stretch, such as the seam between two shots.
- `vid probe <id> --at S` prints every piece of text on screen at a moment with its box, colour, font and how much of it is visible. Use it when a frame is too small to judge.

Describe each sheet to yourself as a stranger would before judging it: what is on screen, what the eye goes to first, what can be read. If the description doesn't match the storyboard, that is the finding.

## Order of concern

1. **Directions.** Go through the ledger. For each direction, find the frame that proves it. No frame, not met.
2. **Legibility.** Every word readable at a glance: large enough, enough contrast with what is behind it, not crossing the speaker's face, inside the frame.
3. **Brand.** The theme's colours where the theme says, and no others. The fonts from the tokens.
4. **Composition.** Graphics sit in the room the footage has. Nothing collides with the speaker's head or hands. Margins are even.
5. **Timing.** Things land on their words. Nothing is cut off mid-move at either end of a shot. Text holds long enough to read.
6. **Consistency.** Shots share the motion language: the same family of entrances, the same accent, the same type sizes for the same kinds of thing.

## Writing a finding

`<time> · <where> · <what is wrong> → <the change>`, with a severity:

- **P0**: misses a direction, or is broken (text off-frame, unreadable, wrong words, a blank frame). Always sent back.
- **P1**: looks amateur (collides with the speaker, uneven, mistimed, off-brand). Sent back while the target time allows.
- **P2**: could be better. Left alone unless everything else is done.

Fix text first, then timing, then detail. One pass back per shot is the norm; a third pass rarely pays for its time.
