# Moving the camera

The footage is one locked-off shot, and an edit feels shot on several cameras when its framing changes. All of these scale or move a wrapper around the footage, never the `<video>` itself. A shot that moves the camera is a full shot, since the footage changes.

When the shot also has the speaker's cutout, put the plate and the cutout in the same wrapper so they move as one, and leave the graphics outside it.

```html
<div id="camera" class="layer">
  <video id="plate" class="clip footage" ...></video>
</div>
```

## Punch-in

A fast move closer on a word. It adds emphasis and hides a jump cut. `starters/punch-in.html` is this.

```js
gsap.set("#camera", { transformOrigin: `${FACE.x + FACE.w / 2}px ${FACE.y + FACE.h * 0.6}px` });
tl.fromTo("#camera", { scale: 1 }, { scale: 1.14, duration: 0.35, ease: "expo.out" }, at);
tl.to("#camera", { scale: 1, duration: 0.6, ease: "power2.inOut" }, DURATION - 0.7);
```

- Scale 1.08 to 1.2. Past about 1.25 the footage goes soft.
- Centre it on the face, slightly below the eyes, so the head doesn't leave the top of the frame.
- Release before the shot ends, or the cut back to the untouched footage will jump. A shot that should stay punched in to its end is cut as a hard cut on purpose: start the scale at its final value at 0 and never release, and make the neighbouring shot do the same or differ by at least 15%.

## Hard cut-in

No move at all: the shot simply plays at a tighter scale from its first frame to its last. It reads as a cut to a second camera.

```js
gsap.set("#camera", { scale: 1.2, transformOrigin: `${focusX}px ${focusY}px` });
```

## Slow push

A drift closer over the whole shot, for a line that builds. Linear or nearly so, and small.

```js
tl.fromTo("#camera", { scale: 1 }, { scale: 1.06, duration: DURATION, ease: "none" }, 0);
```

The next shot begins at scale 1, so this ends with a small jump. End the push shot under a cover or at a cut in the footage.

## Making room

When a panel or a title needs more space than the frame has beside the speaker, move the speaker over. Scale up enough to have picture to spare, then shift.

```js
const SCALE = 1.16;
const SHIFT = FRAME.width * 0.07; // at most (SCALE - 1) / 2 of the width, or the frame's edge shows

tl.fromTo("#camera", { scale: 1, x: 0 }, { scale: SCALE, x: SHIFT, duration: 0.6, ease: "power3.inOut" }, at); // speaker moves right, room opens on the left
tl.to("#camera", { scale: 1, x: 0, duration: 0.6, ease: "power3.inOut" }, DURATION - 0.7);
```

Start the graphic's entrance as the move passes halfway, so the two read as one gesture. `kit.free` measured the face before the move, so add the shift to its `x` when placing things.

## Energy without shake

Random shake needs randomness, and looks cheap. For impact on a single word, a two-frame scale kick does more:

```js
tl.fromTo("#camera", { scale: 1.06 }, { scale: 1, duration: 0.3, ease: "power3.out" }, at);
```

## What to avoid

- Rotation on a talking head. It reads as a mistake.
- Zooming on every sentence. Keep punch-ins for the two or three lines that deserve them.
- Moving the camera while a graphic is also arriving, unless the two are one gesture.
- Scaling below 1. There is no picture outside the frame.
