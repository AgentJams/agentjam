# The page contract

What HyperFrames and `vid check` hold a page to. A page that breaks one of these renders wrong, or is refused.

## Structure

- The root element carries `data-composition-id` (the shot's id), `data-start="0"`, `data-duration`, `data-width` and `data-height`, as `vid new` wrote them. `vid check` compares them with the shot.
- The page links `studio/fonts.css` and `tokens.css`, and loads scripts only from `studio/` and from files beside it.
- No URLs. The sandbox is offline, so `http://` and `https://` anywhere in the page fail the check (SVG's `xmlns` is exempt). Images, data and scripts are files beside the page.
- Every file the page names in `src` or `href` exists beside it.

## Footage

- The footage is `<video class="clip footage" src="plate.mp4" data-start="0" data-duration="<shot seconds>" data-media-start="0" muted playsinline>`. The cutout is the same with `src="cutout.webm"`.
- Never set `currentTime`, call `play()` or `pause()`, or tween the video element itself. To move or scale footage, wrap it in a plain `div` and tween the wrapper. Wrap the plate and the cutout in the same wrapper so they move together.
- Don't put CSS `filter` on footage. Blur, dim, desaturate and tint come from `vid plate`, which treats the frames themselves.
- Footage keeps the base's timing. A shot never slows, speeds, freezes or reorders it, because the voice plays on underneath.

## Time

The renderer seeks; it never plays. The same time must always give the same picture.

- One GSAP timeline, created with `{ paused: true }`, registered as `window.__timelines["<id>"]` once its tweens are added. Build it synchronously while the script first runs: tweens added later, from a promise or a timer, are missed.
- No CSS `animation` or `transition`, no `setTimeout` or `setInterval`, no `requestAnimationFrame`, no `Date.now()` or `performance.now()`.
- No `repeat: -1`. Repeat a fixed number of times that fits the shot.
- No `Math.random()` and no GSAP `"random(...)"` values: each differs between page loads, and a render loads the page several times. `kit.seeded(n)` gives numbers that repeat.
- Use `fromTo` with both ends stated, at an absolute position on the timeline. A `to` tween reads its start from wherever the element happens to be, which depends on the order frames were visited.

## Elements that appear for part of the shot

Two ways, and they don't mix on one element:

- **Tween it.** The element is in the page from the start with its hidden state set by the tween's `from` values (`opacity: 0` and so on). This is the normal way and all the starters use it.
- **Clip it.** Give it `class="clip"` with `data-start` and `data-duration` in seconds of the shot, and HyperFrames shows it only for that span. Never tween `display`, `visibility` or `autoAlpha` on a clip. Animate a child of the clip instead.

To hide something instantly at a moment, `tl.set(element, { opacity: 0 }, at)`.

## Transforms

- An element GSAP transforms must not also have a CSS `transform`, because GSAP overwrites it. Position with a wrapper: the wrapper holds the CSS placement (`left`, `top`, `transform: translate(...)`), and the child inside it is what GSAP moves.
- Centre with flexbox or a wrapper, never with `translate(-50%, -50%)` on the animated element itself.

## Script scope

The page's script runs at the top level, where `top`, `location`, `window` and `document` already exist and can't be declared again. `const top = ...` stops the whole script. Name things for what they are: `titleTop`, `panelLeft`.

## Size

The page is exactly `data-width` by `data-height` CSS pixels, and all positions are in those pixels. Use the frame's size for layout, and `var(--safe)` from the tokens as the margin to keep text inside.
