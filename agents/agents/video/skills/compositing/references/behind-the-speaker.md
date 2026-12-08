# Type behind the speaker

The effect: large words in the room behind the speaker, who stands in front of them. It works because the eye completes letters it sees most of, and it fails when the speaker hides too much.

## Method

1. **Start from the starter.** `vid new <id> --start S --end E --starter compositing/title-behind` makes the page and cuts the speaker out. It prints how much of the frame the speaker covers and where their outline runs.
2. **Write the words as lines.** Each `.line` is one line of the title. Break by sense and try to balance the line lengths, because each line is fitted to the width separately and a short line becomes a tall one.
3. **Fit to the frame, not to the gap.** Size each line to span 70 to 90% of the frame's width. The words are meant to run behind the speaker and out the other side.
4. **Choose the height.** Centre the block on the speaker's head and shoulders, so the head overlaps the type's middle. A title entirely above the head isn't behind anyone, and one at chest height is mostly hidden by the torso.
5. **Check which words the speaker covers.**

```bash
vid check <id> --expect "Every|Word|Of|The|Title" && vid snap <id> --at 1.5,2.5,3.5
vid probe <id> --at 2.5
```

`vid probe` prints for each word "behind the speaker, N% covered". Aim for no word above about 55%, and none above 65% at any moment it is on screen.

## When a word is hidden

Try these in order. Each keeps every word of the title.

- **Rebreak the lines** so the speaker falls on a space or between two words. A two-line title with the speaker between "STUCK IN" and "THE" hides less than one with "IN THE" directly behind the head.
- **Shift the block sideways** by a fraction of a letter's width, so the head covers the join between two letters rather than one whole letter.
- **Change the size.** Larger type has larger letters, and the same head hides a smaller share of each. If one short word sits right behind the head, making everything bigger often fixes it.
- **Offset the lines** left and right of centre, so the speaker crosses each line at a different place.
- **Move the speaker.** Shift the camera wrapper (plate and cutout together) a little to one side.
- **Put the hidden word in front.** As a last resort a single word may move to `#front`, beside the speaker, in the same style. Say so in your notes, since part of the title is then not behind them.

Never drop a word, shrink the title until it fits in the gap beside the speaker, or leave a word that can't be read.

## Making it sit in the room

- **Dim the room, not the speaker.** A wash of `var(--surface)` at 0.3 to 0.5 opacity in `#behind`, under the type, darkens the background and leaves the speaker bright, which pushes the type back and the speaker forward.
- **Colour.** Type in `var(--ink)` with one word in `var(--accent)`. On a bright room, dim more or use a dark ink.
- **Weight.** The heaviest weight the display font has. Hairlines vanish at the cutout's edge.
- **Edge.** The cutout's edge is slightly soft. Fine detail right at the edge, such as thin strokes or small text, shows the softness. Large flat shapes hide it.
- **Depth.** A slight scale-up of the type over the shot (1 to 1.04, linear) while the speaker stays still reads as depth between them. Keep it tiny.

## Motion

- Words land as they are said, or together on the phrase's first word when it is said quickly. A four-word title said in under a second should not take two seconds to arrive.
- Blur-in and rise-from-mask both suit large type. Per-letter effects are too busy at this size.
- Everything that has landed stays until the exit, and all the words are on screen together for at least a second.
- Exit together, with the dim leaving last.

## When it won't work

- The speaker fills more than about half the frame. There is no room behind them: use a title in front, or a cover.
- The cutout is poor in this stretch (a snapshot shows holes, or background clinging to the speaker). Hair against a busy background and fast gestures are the usual causes. Shorten the shot to the frames that work, or put the title in front.
- The title is long. More than five or six words can't be both large and uncovered. Put the key phrase behind and the rest in front, smaller, if the direction allows.
