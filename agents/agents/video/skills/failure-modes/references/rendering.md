# Rendering problems

## Nothing appears, or the check won't pass

| Symptom | Cause | Fix |
| --- | --- | --- |
| `The page raised: Identifier 'top' has already been declared` | `top`, `location`, `window` and `document` exist at the top level of a script and can't be declared | Rename: `titleTop`, `panelLeft` |
| `The page raised: X is not defined` | A plugin or library was used without its script tag, or before it loaded | Add `<script src="studio/gsap/X.min.js">` before the page's script, and `gsap.registerPlugin(X)` |
| `The page raised: Cannot read properties of null` | A selector matched nothing, usually an element created later in the script or a mistyped id | Create elements before selecting them. Check the id |
| `The timeline isn't registered as window.__timelines["<id>"]` | The page never registers its timeline under the shot's id | End the script with `window.__timelines["<id>"] = tl;`, outside any callback |
| `The page never became ready to seek` | The script stopped before it registered the timeline, or registers it inside a promise or a timer | Fix the error reported above it. Register the timeline while the script first runs |
| `HyperFrames could not check the page` | The HTML is malformed enough that it couldn't be parsed | Look for an unclosed tag or script |
| `Nothing but footage is on screen at any sampled time` | Tweens are placed after the shot ends, or elements start hidden and nothing reveals them | Print the times you computed. A `null` from `kit.spoken` used as a time puts a tween at 0 or nowhere |
| The check passes but a snapshot shows nothing at a moment you expected something | The moment is before the entrance or after the exit | `vid probe <id> --at S` lists what is on screen then |

When a script error is reported, fix it before anything else. Every finding after it describes a page that only half ran.

## The render differs from the snapshots

The renderer loads the page several times and visits frames in no fixed order. Anything that isn't a pure function of the timeline's time comes out differently each time.

| Cause | Fix |
| --- | --- |
| CSS `animation` or `transition` | Remove it. Tween on the timeline |
| `setTimeout`, `setInterval`, `requestAnimationFrame` | Remove it. Place a `tl.call` or a `tl.set` at the time instead |
| `Math.random()`, GSAP `"random(a, b)"`, `gsap.utils.random` | `kit.seeded(n)` |
| `Date.now()`, `new Date()`, `performance.now()` | Derive from `tl.time()` |
| `repeat: -1` | A fixed `repeat` that fits the shot |
| Tweens created inside `document.fonts.ready.then(...)` or another promise | Build all tweens while the script first runs. Only sizes and positions go in `kit.layout` |
| A `to` tween whose start depends on another tween still running | `fromTo`, with both ends stated |
| A `<canvas>` drawn once at load | Redraw it in the timeline's `onUpdate`, from `tl.time()` |

## Things move wrongly

| Symptom | Cause | Fix |
| --- | --- | --- |
| An element jumps when its entrance starts | It has a CSS `transform` (often `translate(-50%, -50%)`), which GSAP replaces | Centre with a wrapper or flexbox, and animate the child |
| An element is visible before its entrance | Its starting state is in a `from` or `to` tween placed later, or `immediateRender: false` was set | `fromTo` at the entrance time. GSAP applies the start values straight away |
| An element reappears after its exit | A later tween on the same property, or a `set` at an earlier time fighting it | One entrance and one exit per property per element |
| Staggered items arrive out of order | The stagger runs over a NodeList in document order, not visual order | Pass the elements in the order you want |
| The exit is cut off | It ends after the shot does | `const leaves = DURATION - 0.4;` and keep exits shorter than that margin |
| Motion stutters | A property that forces layout is animated: `left`, `top`, `width`, `height`, `font-size` | Transforms and opacity |

## Text problems

| Symptom | Cause | Fix |
| --- | --- | --- |
| Text overflows its box or the frame in the render but not while writing | It was measured in a fallback font before the real one loaded | `kit.fit`, which fits again when fonts load, or `kit.layout` for anything else that measures |
| A heavy font looks smeared, or a light one looks bold | The family has no such weight and the browser faked it | Keep `font-synthesis: none` on the root, and use a weight the family has |
| A font token is set but the text looks like a system font | The family name is misspelled in `tokens.css` | Use the exact name from `vid fonts` |
| Words run together after splitting | The spaces between word wrappers were lost | `kit.splitWords` keeps them. A hand-rolled split must append a space between wrappers |
| A masked word is clipped at its descenders or its italics | The mask is exactly the word's box | `kit.splitWords` pads its masks. Add padding and an equal negative margin to your own |
| After a colour sweep or a wipe, the tail of a g or a y keeps the old colour or is missing | The swept copy or the wiped text clips to its own box, and at a display `line-height` the letters hang below it | Padding and an equal negative margin on the element that clips, as in `kinetic-type/references/emphasis.md`. `vid check` reports it |
| Letters jitter as a number counts | Proportional digits | `font-variant-numeric: tabular-nums` |

## Footage and cutout problems

| Symptom | Cause | Fix |
| --- | --- | --- |
| The footage is black, frozen or out of step | The `<video>` element was tweened, or its `data-` attributes or `src` handling were changed | Restore the element from the starter. Animate a wrapper |
| The speaker has a double edge or a ghost | The plate and the cutout moved apart | Put both in one wrapper and move only the wrapper |
| A halo of background clings to the speaker | The matte is soft there: hair, fast hands, a similar-coloured background | Avoid fine detail right behind the edge. A dim behind the speaker hides most halos |
| The speaker is missing | A blurred plate made without `--subject` is used with no cutout above it | Add the cutout layer, or remake the plate with `--subject` |
| `The page loads cutout.webm, which doesn't exist` | The shot has no cutout yet | `vid matte <id>` |
| In an overlay shot, nothing is behind the speaker in the final video | Overlays render only their graphics, on top of everything | Make it a full shot |

## Slow or failing renders

- A shot renders at roughly the speed of the footage, slower with large blurs, `backdrop-filter`, many SVG filters or thousands of elements. Prefer `vid plate` blurs to CSS blurs over large areas.
- Images should be no larger than they are shown. A 6000-pixel photo scaled down in CSS costs every frame.
- If a render fails with a timeout, the page is doing too much per frame. Simplify the heaviest effect first.
