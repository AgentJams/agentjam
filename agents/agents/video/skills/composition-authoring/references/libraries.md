# Libraries

All are files under `studio/`, loaded with a script tag before the page's own script. Nothing else can be loaded.

## GSAP 3 (always loaded)

`studio/gsap/gsap.min.js` drives the timeline. Its plugins are beside it and are loaded and registered when needed:

```html
<script src="studio/gsap/gsap.min.js"></script>
<script src="studio/gsap/CustomEase.min.js"></script>
<script>
  gsap.registerPlugin(CustomEase);
</script>
```

| Plugin | Use it for |
| --- | --- |
| `SplitText` | Splitting type into lines, words and characters: `new SplitText("#title", { type: "words,chars" })`. `kit.splitWords` covers the word case with a mask built in |
| `DrawSVGPlugin` | Drawing strokes on and off by percentage: `tl.fromTo(path, { drawSVG: "0%" }, { drawSVG: "100%" })`, or from the middle outwards with `"50% 50%"`. `kit.draw` covers the plain case |
| `MorphSVGPlugin` | Turning one SVG path into another: `tl.to("#a", { morphSVG: "#b" })` |
| `MotionPathPlugin` | Moving an element along a path: `tl.to(dot, { motionPath: { path: "#route", align: "#route", alignOrigin: [0.5, 0.5] } })` |
| `CustomEase` | An easing curve of your own: `CustomEase.create("snap", "M0,0 C0.2,0 0.1,1 1,1")` |
| `CustomBounce`, `CustomWiggle`, `EasePack` | Bounces with squash, wiggles, and the `rough`, `slow` and `expoScale` eases |
| `ScrambleTextPlugin`, `TextPlugin` | Text that decodes into place or types on. Set `ScrambleTextPlugin`'s characters explicitly and keep it short, since it draws from random characters |
| `Flip` | Animating an element from one layout to another |
| `Physics2DPlugin` | Velocity, gravity and friction for bursts of particles. Give every particle its values from `kit.seeded`, never from `"random(...)"` |

Not for shots: `ScrollTrigger`, `ScrollSmoother`, `Observer`, `Draggable`, `GSDevTools`. They respond to a user, and no one is there.

## Anime.js 4

`studio/anime/anime.umd.min.js`. GSAP's timeline is what the renderer seeks, so drive everything from it. Use Anime.js only for a helper GSAP lacks, never for a second timeline.

## D3 7

`studio/d3/d3.min.js`. Use it for arithmetic and geometry, not for animation: scales (`d3.scaleLinear`, `d3.scaleBand`), shape generators (`d3.line`, `d3.area`, `d3.arc`, `d3.pie`, `d3.linkHorizontal`), layouts (`d3.hierarchy`, `d3.tree`, `d3.pack`) and number formats. Build the SVG with it once while the script runs, then animate the result with GSAP.

`d3.transition` and `d3.timer` run on the clock and render as a still frame. `d3.forceSimulation` is fine when stepped a fixed number of times with `simulation.stop()` and `simulation.tick(n)` before drawing.

## Rough.js 4

`studio/rough/rough.js` draws hand-sketched shapes into an SVG:

```js
const sketch = rough.svg(document.querySelector("#drawing"));

document.querySelector("#drawing").append(
  sketch.rectangle(20, 20, 400, 200, { stroke: kit.token("accent"), strokeWidth: 4, roughness: 1.6, seed: 7 }),
);
```

Pass a `seed` to each shape so two shapes don't wobble identically, and pass colours with `kit.token`, since Rough.js needs real values. Its strokes are SVG paths, so `kit.draw` draws them on.

## SVG, canvas and CSS

Plain SVG is the right tool for most diagrams: it is sharp at any size and every part can be tweened. A `<canvas>` works for many particles, drawn inside the timeline's `onUpdate` from the timeline's time. CSS gradients, `clip-path`, `mask-image`, `mix-blend-mode` and `backdrop-filter` all render.
