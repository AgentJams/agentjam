# Choreography

## One shot

A shot has four phases. Name the time each starts before writing any tween.

1. **Set-up** (0.2 to 0.5 s): the stage changes to receive the graphic. The footage dims, a scrim or a panel arrives, the camera moves. Structure may lead the voice.
2. **Arrival**: the content lands, on the words it belongs to.
3. **Hold**: nothing moves, or one small emphasis happens. The viewer reads.
4. **Exit** (0.25 to 0.45 s): everything leaves together and the stage returns, finishing before the shot ends.

```js
const lands = kit.landings(WORDS, TEXTS, { from: 0.4 });
const setUp = Math.max(0, lands[0] - 0.3);
const leaves = DURATION - 0.4;
```

Rules of thumb:

- No more than three things move at once, and they move as one gesture: same start, related directions.
- Give the eye a path. Elements arrive in reading order, or outward from the subject.
- A small move before the main one (anticipation, 0.06 to 0.12 s, in the opposite direction) and a settle after it (0.04 to 0.08 s) make a big move feel physical. Use them on one hero element, not on everything.
- Related elements share timing. A label and its connector arrive together; a number and its bar grow together.
- Distance scales with size. Small elements move a little, large surfaces move a lot. A move of about a third of the element's own size reads as deliberate.

## One video

A motion language is five decisions, made once and written at the top of the storyboard and in every brief:

| Decision | Examples |
| --- | --- |
| Easing family for arrivals | `expo.out` everywhere; or `back.out(1.5)` for labels and `power3.out` for the rest |
| Base duration | 0.5 s arrivals, 0.25 s exits |
| How type enters | Rises from a mask, word by word |
| How surfaces enter and leave | Wipe up from the bottom, wipe on upwards |
| Intensity | How far things travel, whether anything overshoots, whether the camera moves |

Personalities, as starting points:

| Feel | Arrivals | Easing | Overshoot | Camera |
| --- | --- | --- | --- | --- |
| Energetic | 0.2 to 0.35 s | `expo.out`, `power4.out` | 15 to 30% on small things | Punch-ins on key words |
| Playful | 0.3 to 0.5 s | `back.out(1.7)` | 10 to 20% | Occasional |
| Premium | 0.5 to 0.8 s | `power3.out`, `power2.inOut` | None | Slow pushes |
| Corporate | 0.35 to 0.5 s | `power2.out`, `power3.out` | None | Rare |

`edit-feels` has fuller recipes, with type and colour to match.

## Rhythm against speech

- Find the stressed words. Speakers lean on a few words per sentence, and those are where things land.
- Leave the first second of a sentence alone when the sentence is the point. Graphics that arrive on the opening word compete with it.
- After a big moment, give two or three seconds of rest before the next one.
