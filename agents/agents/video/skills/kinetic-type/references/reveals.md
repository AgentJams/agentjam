# Reveals

Each recipe assumes `words` from `kit.splitWords` and `lands` from `kit.landings`, on the page's timeline `tl`.

## Rise from a mask

The default. Each word rises from behind its own baseline. Decisive and clean, and it suits any feel by changing only the ease.

```js
const words = kit.splitWords(title);

words.forEach((word, index) => tl.fromTo(word, { yPercent: 115 }, { yPercent: 0, duration: 0.55, ease: "expo.out" }, lands[index]));
```

## Blur in

Words sharpen out of a soft blur with a small rise. Filmic, and good for large type behind the speaker. The blur must spill outside the word, so split without the mask.

```js
const words = kit.splitWords(title, { mask: false });

words.forEach((word, index) =>
  tl.fromTo(word, { opacity: 0, yPercent: 30, filter: "blur(14px)" }, { opacity: 1, yPercent: 0, filter: "blur(0px)", duration: 0.6, ease: "expo.out" }, lands[index]),
);
```

## Grey to ink

The whole line is on screen, dim, from the start, and each word brightens as it is said. The viewer sees where the sentence is going. Good for quotes and for a sentence longer than a title.

```js
const words = kit.splitWords(quote, { mask: false });

tl.fromTo(words, { opacity: 0 }, { opacity: 0.35, duration: 0.4, ease: "power2.out" }, 0.2);
words.forEach((word, index) => tl.to(word, { opacity: 1, duration: 0.15, ease: "power2.out" }, lands[index]));
```

## Per character

For one short word. Load and register `SplitText`.

```js
const split = new SplitText("#word", { type: "chars" });

tl.fromTo(split.chars, { opacity: 0, yPercent: 60 }, { opacity: 1, yPercent: 0, duration: 0.45, ease: "back.out(1.6)", stagger: 0.03 }, at);
```

## Slam

One heavy word that hits. It starts oversized and lands in a few frames, and a kick on the camera wrapper sells the impact.

```js
tl.fromTo(word, { opacity: 0, scale: 1.6 }, { opacity: 1, scale: 1, duration: 0.2, ease: "power4.in" }, at);
tl.fromTo("#camera", { scale: 1.05 }, { scale: 1, duration: 0.35, ease: "power3.out" }, at + 0.2);
```

## Line by line

For two or three lines that should arrive as lines. Each line is its own element inside a clipping wrapper.

```html
<div class="line-mask"><div class="line">First line</div></div>
<div class="line-mask"><div class="line">Second line</div></div>
```

```css
.line-mask { overflow: hidden; padding: 0.12em 0; margin: -0.12em 0; }
```

```js
tl.fromTo(".line", { yPercent: 115 }, { yPercent: 0, duration: 0.7, ease: "power4.out", stagger: 0.12 }, at);
```

The padding and its equal negative margin give the mask room for the tails of g, j, p, q and y, which hang below the line's box at a display `line-height`, without moving the line.

## Type on

Characters appearing in order behind a cursor, for a search, a prompt, a message or code. Use a monospace or the body font, and keep the pace near 28 characters a second.

```js
const split = new SplitText("#typed", { type: "chars" });

gsap.set(split.chars, { opacity: 0 });
split.chars.forEach((char, index) => tl.set(char, { opacity: 1 }, at + index * 0.035));
```

## Word swap

One word in a fixed sentence changes: "Built for *teams*" becomes "Built for *founders*". Stack the alternatives in one clipping slot and roll them through it.

```html
<span class="slot"><span class="option">teams</span><span class="option">founders</span></span>
```

```css
.slot { display: inline-grid; overflow: hidden; vertical-align: bottom; padding: 0.12em 0; margin: -0.12em 0; }
.option { grid-area: 1 / 1; }
```

```js
options.forEach((option, index) => {
  if (index > 0) tl.fromTo(option, { yPercent: 115 }, { yPercent: 0, duration: 0.45, ease: "expo.out" }, times[index]);
  if (index < options.length - 1) tl.to(option, { yPercent: -115, duration: 0.45, ease: "expo.out" }, times[index + 1]);
});
```

Set the first option visible in CSS and the others at `yPercent: 115` with `gsap.set`. The slot is as wide as its widest option, so centre-aligned sentences don't jump.

## Leaving

The group leaves together, faster than it arrived: up through the mask, a blur out, or a plain fade. See `motion/references/entrances-and-exits.md`.
