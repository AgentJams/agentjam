# Entrances and exits

Recipes as GSAP calls on the page's timeline `tl`, at a time `at`. Each states both ends, as the renderer requires. Adjust distances to the element's size: a move of about a third of the element's own height or width reads as deliberate, and more reads as flying in.

## Entrances

### Rise from a mask

The cleanest entrance for type. The word sits in a wrapper that clips it and rises into view, so it appears from its own baseline rather than fading. `kit.splitWords` builds the wrappers.

```js
tl.fromTo(word, { yPercent: 115 }, { yPercent: 0, duration: 0.55, ease: "expo.out" }, at);
```

### Blur in

Soft and filmic. Good for large type behind the speaker and for calm videos. Split with `mask: false` so the blur isn't clipped.

```js
tl.fromTo(word, { opacity: 0, yPercent: 30, filter: "blur(14px)" }, { opacity: 1, yPercent: 0, filter: "blur(0px)", duration: 0.6, ease: "expo.out" }, at);
```

### Pop

For labels, badges, nodes and anything that belongs to a point on screen. Set `transformOrigin` to the side it is anchored to.

```js
tl.fromTo(label, { opacity: 0, scale: 0.8 }, { opacity: 1, scale: 1, duration: 0.45, ease: "back.out(1.5)" }, at);
```

### Slide from an edge

For panels and lower thirds, from the side of the frame they sit against.

```js
tl.fromTo(panel, { opacity: 0, x: -60 }, { opacity: 1, x: 0, duration: 0.5, ease: "power3.out" }, at);
```

### Wipe

Reveals an element along one direction with a hard edge. Good for bars, underlines, images and full-frame surfaces. `inset()` takes top, right, bottom, left.

```js
tl.fromTo(bar, { clipPath: "inset(0% 100% 0% 0%)" }, { clipPath: "inset(0% 0% 0% 0%)", duration: 0.5, ease: "power3.inOut" }, at);
```

### Scale from a line

A rule, an underline or a bar growing from one end.

```js
tl.fromTo(rule, { scaleX: 0 }, { scaleX: 1, duration: 0.6, ease: "power4.out" }, at); // with transform-origin: left center
```

### Draw on

For strokes: arrows, connectors, circles around a word, chart lines.

```js
kit.draw(tl, "#arrow path", { at, duration: 0.5 });
```

### Slam

A hard hit for a single heavy word. It arrives oversized and lands in a few frames. Use it once in a video.

```js
tl.fromTo(word, { opacity: 0, scale: 1.6 }, { opacity: 1, scale: 1, duration: 0.22, ease: "power4.in" }, at);
```

### Type on

Characters appearing in order, for code, a search query or a quoted message. Split into characters with `SplitText` and reveal each with a `set`.

```js
chars.forEach((char, index) => tl.set(char, { opacity: 1 }, at + index * 0.035)); // each starts at opacity 0 in CSS
```

## Exits

Exits are shorter and simpler than entrances, and the group leaves together.

```js
tl.to(group, { opacity: 0, duration: 0.25, ease: "power2.in" }, leaves);                                    // fade
tl.to(words, { yPercent: -115, duration: 0.3, ease: "power3.in", stagger: 0.02 }, leaves);                  // up through the mask
tl.to(panel, { opacity: 0, x: -40, duration: 0.3, ease: "power2.in" }, leaves);                             // back to its edge
tl.to(surface, { clipPath: "inset(0% 0% 100% 0%)", duration: 0.45, ease: "power3.inOut" }, leaves);          // wipe away
tl.to(words, { opacity: 0, filter: "blur(10px)", duration: 0.28, ease: "power2.in", stagger: 0.03 }, leaves); // blur out
```

`to` is fine for an exit, because the entrance before it already fixed where the element is. Set `leaves` so the exit ends a few frames before the shot does: `const leaves = DURATION - 0.4;`.

## Emphasis while holding

One of these, once, on the word that matters. Not all of them, and not on a loop.

```js
tl.fromTo(word, { scale: 1 }, { scale: 1.08, duration: 0.18, ease: "power2.out", yoyo: true, repeat: 1 }, at);  // a single pulse
tl.set(word, { color: kit.token("accent") }, at);                                                              // colour change on its word
tl.fromTo(underline, { scaleX: 0 }, { scaleX: 1, duration: 0.4, ease: "power3.out" }, at);                      // underline it
```

## Dimming the rest

When one of several elements is the subject, lower the others rather than raising it.

```js
tl.to(others, { opacity: 0.35, duration: 0.3, ease: "power2.out" }, at);
```
