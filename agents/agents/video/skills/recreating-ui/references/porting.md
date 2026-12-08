# Porting interface code to a shot

## Tailwind to CSS

Tailwind's scale runs in steps of 4 px: `p-4` is `padding: 16px`, `gap-2` is `gap: 8px`, `w-64` is `width: 256px`, and `-mt-1` is `margin-top: -4px`. A value in brackets, such as `w-[372px]`, is used as written.

| Class | CSS |
| --- | --- |
| `text-xs` `text-sm` `text-base` `text-lg` `text-xl` `text-2xl` `text-3xl` | 12/16, 14/20, 16/24, 18/28, 20/28, 24/32, 30/36 px font size and line height |
| `font-medium` `font-semibold` `font-bold` | `font-weight` 500, 600, 700 |
| `rounded-sm` `rounded` `rounded-md` `rounded-lg` `rounded-xl` `rounded-2xl` `rounded-full` | 2, 4, 6, 8, 12, 16 and 9999 px radius |
| `border` `border-2` | 1 px and 2 px solid borders |
| `shadow-sm` | `0 1px 2px rgb(0 0 0 / 0.05)` |
| `shadow` `shadow-md` | `0 1px 3px rgb(0 0 0 / 0.1)`, `0 4px 6px -1px rgb(0 0 0 / 0.1)` |
| `shadow-lg` | `0 10px 15px -3px rgb(0 0 0 / 0.1)` |
| `flex` `items-center` `justify-between` `flex-col` | `display: flex`, `align-items: center`, `justify-content: space-between`, `flex-direction: column` |
| `grid grid-cols-3` | `display: grid; grid-template-columns: repeat(3, minmax(0, 1fr))` |
| `opacity-50` | `opacity: 0.5` |

Colour classes such as `bg-slate-900` or `text-emerald-500` name Tailwind's palette. When the reference has no stylesheet giving their values, a screenshot gives them: read the colour from it and make it a token. Classes that read CSS variables, such as `bg-primary`, take their values from the stylesheet that defines the variables.

## Animation code to GSAP

| In the reference | On the timeline |
| --- | --- |
| `initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}` | `tl.fromTo(el, { opacity: 0, y: 8 }, { opacity: 1, y: 0, duration, ease }, at)` |
| `transition={{ duration: 0.3, delay: 0.1 }}` | `duration: 0.3`, and the delay added to `at` |
| `transition={{ type: "spring" }}` | `ease: "back.out(1.4)"` for a little overshoot, `"power3.out"` for none |
| `staggerChildren: 0.05` | `stagger: 0.05` on the tween of the children |
| `exit={{ opacity: 0 }}` under `AnimatePresence` | a tween out before the element's state ends |
| `layout` or `layoutId` | measure both layouts with `kit.box`, then tween `x`, `y` and `scale` between them |
| CSS `transition: transform 200ms ease-out` | a 0.2 s tween with `ease: "power2.out"` at the moment the state changes |
| `@keyframes` with `animation: pulse 2s infinite` | a tween with `repeat` set to cover the shot, never `-1` |
| `setTimeout`, `setInterval`, `useEffect` timers | absolute times on the timeline |

CSS easings map to GSAP's: `ease-out` is `power2.out`, `ease-in-out` is `power2.inOut`, and a `cubic-bezier` is approximated by the `power` ease of the same shape.

## Layouts a library computes

- **Force-directed graphs** (d3-force, react-force-graph): build the same simulation with `d3.forceSimulation(nodes)` and the reference's forces, give every node a starting `x` and `y` from `kit.seeded`, then call `simulation.stop()` and `simulation.tick(300)` inside `kit.layout`. The settled positions are the same on every load.
- **Node graphs** (React Flow and the like): the node positions are in the code or its fixtures. Copy them, and draw each edge as an SVG path between the nodes' handles.
- **Charts** (Recharts, Chart.js): rebuild them with D3 scales from the same data, and animate the bars, lines or arcs as the diagrams skill describes.
