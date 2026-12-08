# Transitions

A transition is how the picture gets from the speaker to a full-frame graphic and back. Inside one shot, both ends are yours: the surface that covers the footage arrives at the start of the shot and leaves at its end, with the footage playing underneath the whole time. Between two shots there is only a cut, so a shot must begin and end on plain footage, or on exactly what its neighbour shows.

A transition should have a cause: something on screen that the move grows out of. Choose one family for the video and repeat it, so the viewer learns it.

## The family

### Wipe

A hard edge crossing the frame. Direct and neutral.

```js
tl.fromTo("#cover", { clipPath: "inset(100% 0% 0% 0%)" }, { clipPath: "inset(0% 0% 0% 0%)", duration: 0.5, ease: "power3.inOut" }, 0);          // up from the bottom
tl.to("#cover", { clipPath: "inset(0% 0% 100% 0%)", duration: 0.45, ease: "power3.inOut" }, DURATION - 0.45);                                    // on upwards and away
```

Leaving in the direction it came from reads as a curtain. Carrying on in the same direction reads as moving forward.

### Colour flood

A band of the accent colour crosses first, with the surface a few frames behind it. Bolder, and it puts the brand colour on screen.

```js
tl.fromTo("#flood", { xPercent: -100 }, { xPercent: 100, duration: 0.7, ease: "power3.inOut" }, 0);
tl.fromTo("#cover", { clipPath: "inset(0% 100% 0% 0%)" }, { clipPath: "inset(0% 0% 0% 0%)", duration: 0.5, ease: "power3.inOut" }, 0.12);
```

### Iris

A circle opening from a point, such as the speaker's face or the spot a graphic will occupy. `circle(radius at x y)`.

```js
tl.fromTo("#cover", { clipPath: `circle(0% at ${x}px ${y}px)` }, { clipPath: `circle(150% at ${x}px ${y}px)`, duration: 0.6, ease: "power3.inOut" }, 0);
```

### Push

The surface slides in and the footage slides out the other side, as if the camera panned. Move the camera wrapper and the cover together.

```js
tl.fromTo("#camera", { xPercent: 0 }, { xPercent: -100, duration: 0.6, ease: "power3.inOut" }, 0);
tl.fromTo("#cover", { xPercent: 100 }, { xPercent: 0, duration: 0.6, ease: "power3.inOut" }, 0);
```

### Scale through

The footage scales up and blurs away while the graphic scales up from small behind it, as if flying through. Energetic.

```js
tl.fromTo("#camera", { scale: 1, opacity: 1 }, { scale: 1.6, opacity: 0, duration: 0.4, ease: "power3.in" }, 0);
tl.fromTo("#cover", { scale: 0.8, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.45, ease: "power3.out" }, 0.25);
```

Put the surface colour on `#root` so the gap between the two isn't black.

### Dip

A fade through the surface colour. Quiet and formal: the cover fades in over 0.3 s. Use it for calm videos and where nothing else fits.

### Hard cut

No transition: the cover is there from the shot's first frame to its last. Right for fast, punchy edits, where a move on every cover would slow the pace. Give the content inside its own entrance.

## Timing

- 0.4 to 0.7 s. Shorter in fast videos, longer in calm ones.
- The content of the cover starts arriving when the transition is about two thirds done, so the eye has somewhere to land.
- The way out starts after the last element has been read, and finishes a few frames before the shot ends.
- Transitions happen in the gaps between phrases. A wipe across the speaker's face mid-sentence feels like an interruption.

## Between two shots

A cut between two shots is clean when they share an edge state: the first ends on plain footage and the second begins on it. To carry something across a cut, such as a title that stays while the picture behind it changes, put it in an overlay shot that spans both.
