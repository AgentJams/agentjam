# Shot briefs

A builder designs and animates one shot knowing only what you send: the brief, the directions tied to the shot, the words said during it, the tokens and the starter page. It has not seen the footage, the storyboard, the other shots or the requester's message. Whatever the brief leaves out, the builder invents.

## What every brief contains

1. **The idea in one sentence.** What the viewer should understand or feel when the shot ends.
2. **The exact words on screen**, spelled and capitalised as they must appear, in quotes. Say which word or words carry the accent colour.
3. **Where things sit**, relative to the speaker and the frame: "behind the speaker, centred on their head, as wide as the frame allows", "in the empty area to the speaker's left". Say what you saw in the footage that matters: which side has room, whether the background is bright or dark, whether the speaker gestures into that space.
4. **When things happen**, tied to spoken words rather than seconds: "each word lands as it is said", "the third label arrives on 'pricing'", "everything is on screen by the time they say 'together' and holds to the end".
5. **How it moves**: the motion language lines from the storyboard, copied in, plus anything particular to this shot.
6. **How it meets its neighbours**: what is on screen just before and just after, and whether this shot's graphics should arrive from nothing or continue something.
7. **What must not happen**, when it matters: "never cover the face", "no captions in this shot".

## Passing directions on

List the ids of the directions the shot must meet in `directions`. The builder is shown each one in the requester's own words, and its page is checked against them when it hands in. In the brief, restate the part that is easy to get wrong, in plain terms: "all four words are visible at the same time by 2.0 s, not two at a time".

## Sending a shot back

When a shot misses, call `buildShots` again with only that shot. The brief for a second pass says what is on screen now, what is wrong with it, and what to change:

- Name the time and the element: "at 1.4 s the second line overflows the frame on the right".
- Say the change, not just the fault: "shrink both lines so the longer one is 85% of the frame's width".
- Say what to keep, so a good part isn't redesigned: "the entrance and the colours are right".

## Length

Six to twelve sentences. Long enough that nothing is guessed, short enough that the important line isn't buried.
