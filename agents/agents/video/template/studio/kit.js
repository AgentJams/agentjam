/**
 * kit: helpers a shot's page loads with <script src="kit.js"></script>, for the things every shot
 * needs and that are easy to get subtly wrong: finding when a phrase is said, landing text on the
 * words, splitting a line into words that can each move, fitting type to a box, measuring where
 * an element is, reading a design token, finding the room beside the speaker, repeatable random
 * numbers, drawing lines on, and counting a number up.
 *
 * Everything here is a function of the timeline's time, so a page built with it renders the same
 * on every seek. Nothing here starts a timer or reads a clock.
 */
/* oxlint-disable unicorn/consistent-function-scoping -- the page loads this as a classic script, whose top level is the page's global scope, so the helpers stay inside this function */
(() => {
  const DRAW_LENGTH = 100;
  const DRAW_GAP = 120;
  const DRAW_HIDDEN = 110;
  const SHOULDER_PER_FACE = 0.75;

  const normalized = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");

  const tokens = (phrase) =>
    phrase.split(/\s+/).map(normalized).filter(Boolean);

  const spoken = (words, phrase, after = 0) => {
    const wanted = tokens(phrase);
    const said = words.map(({ word }) => normalized(word));

    if (wanted.length === 0) return null;

    for (let index = 0; index + wanted.length <= said.length; index++) {
      if (words[index].start < after) continue;

      if (wanted.every((token, offset) => said[index + offset] === token)) {
        return {
          start: words[index].start,
          end: words[index + wanted.length - 1].end,
          index,
        };
      }
    }

    return null;
  };

  const landings = (
    words,
    texts,
    { from = 0, stagger = 0.09, lead = 0.04 } = {},
  ) => {
    const times = [];
    let after = from;

    texts.forEach((text, index) => {
      const found = spoken(words, text, Math.max(0, after - 0.01));
      const fallback = index === 0 ? from : times[index - 1] + stagger;
      const time = found ? Math.max(fallback, found.start - lead) : fallback;

      times.push(Number(time.toFixed(3)));
      after = found ? found.end : after;
    });

    return times;
  };

  const splitWords = (element, { mask = true } = {}) => {
    const text = element.textContent.trim();

    element.setAttribute("aria-label", text);
    element.textContent = "";

    return text.split(/\s+/).map((word, index, all) => {
      const wrapper = document.createElement("span");
      const inner = document.createElement("span");

      wrapper.style.cssText = `display: inline-block; vertical-align: top; ${mask ? "overflow: hidden; padding: 0.12em 0.04em; margin: -0.12em -0.04em;" : ""}`;
      inner.style.cssText = "display: inline-block; will-change: transform;";
      inner.textContent = word;
      wrapper.append(inner);
      element.append(wrapper, index < all.length - 1 ? " " : "");

      return inner;
    });
  };

  const fitOnce = (element, { maxWidth, maxHeight, min, max }) => {
    let low = min;
    let high = max;

    for (let step = 0; step < 12; step++) {
      const size = (low + high) / 2;

      element.style.fontSize = `${size}px`;

      const fits =
        element.scrollWidth <= maxWidth &&
        (maxHeight === undefined || element.scrollHeight <= maxHeight);

      if (fits) low = size;
      else high = size;
    }

    element.style.fontSize = `${Math.floor(low)}px`;

    return Math.floor(low);
  };

  let layingOut = false;

  const layout = (arrange) => {
    const run = () => {
      layingOut = true;

      try {
        // WARNING: `arrange` may run more than once, so it must set sizes and positions rather than
        // add elements or tweens.
        arrange();
      } finally {
        layingOut = false;
      }
    };

    run();
    void document.fonts.ready.then(run);
  };

  const fit = (element, { maxWidth, maxHeight, min = 24, max = 400 }) => {
    const box = { maxWidth, maxHeight, min, max };
    const size = fitOnce(element, box);

    // WARNING: measuring is what makes the browser start loading the fonts, so the promise is read after it.
    if (!layingOut) void document.fonts.ready.then(() => fitOnce(element, box));

    return size;
  };

  const box = (
    element,
    within = document.querySelector("[data-composition-id]"),
  ) => {
    let left = 0;
    let top = 0;

    for (
      let node = element;
      node && node !== within;
      node = node.offsetParent
    ) {
      left += node.offsetLeft;
      top += node.offsetTop;
    }

    const width = element.offsetWidth;
    const height = element.offsetHeight;

    return {
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      cx: left + width / 2,
      cy: top + height / 2,
    };
  };

  const token = (name) =>
    getComputedStyle(document.documentElement)
      .getPropertyValue(`--${name}`)
      .trim();

  /**
   * Finds the room around the speaker: the areas of the frame to the left of the face, to its
   * right and above it, inside the safe margin.
   *
   * @param face The box the face stays within, { x, y, w, h } in pixels, or null when there is none.
   * @param frame width and height of the page; safe: the margin to keep from its edges; gap: the
   * space to keep from the speaker; body: keep clear of where the shoulders are likely to be,
   * rather than of the face alone, for anything that reaches below the chin.
   * @return { left, right, above, wider }, each area as { x, y, w, h }; wider is "left" or "right".
   */
  const free = (face, { width, height, safe = 96, gap = 80, body = false }) => {
    const inner = {
      x: safe,
      y: safe,
      w: width - 2 * safe,
      h: height - 2 * safe,
    };

    if (!face)
      return {
        left: { ...inner, w: inner.w / 2 },
        right: { ...inner, x: width / 2, w: inner.w / 2 },
        above: inner,
        wider: "left",
      };

    const shoulder = body ? face.w * SHOULDER_PER_FACE : 0;
    const leftEdge = Math.max(safe, face.x - shoulder - gap);
    const rightEdge = Math.min(width - safe, face.x + face.w + shoulder + gap);

    const left = {
      x: safe,
      y: safe,
      w: Math.max(0, leftEdge - safe),
      h: inner.h,
    };

    const right = {
      x: rightEdge,
      y: safe,
      w: Math.max(0, width - safe - rightEdge),
      h: inner.h,
    };

    const above = {
      x: safe,
      y: safe,
      w: inner.w,
      h: Math.max(0, face.y - gap - safe),
    };

    return { left, right, above, wider: left.w >= right.w ? "left" : "right" };
  };

  const slots = (count, face, frame) => {
    const head = free(face, frame);
    const body = free(face, { ...frame, body: true });
    const safe = frame.safe ?? 96;
    const minWidth = frame.minWidth ?? 260;
    const top = frame.top ?? safe;
    const bottom = frame.bottom ?? frame.height - safe;
    const chin = face ? face.y + face.h : Infinity;
    const sides = ["left", "right"].filter((side) => head[side].w >= minWidth);
    const room = sides.reduce((total, side) => total + head[side].w, 0);

    const column = (side, size) =>
      Array.from({ length: size }, (_, index) => {
        const y = top + ((bottom - top) * (index + 0.5)) / size;

        const area =
          sides.length === 0
            ? { x: safe, w: frame.width - 2 * safe }
            : y > chin && body[side].w >= minWidth
              ? body[side]
              : head[side];

        return { x: area.x, y, w: area.w, side };
      });

    if (sides.length < 2) return column(sides[0] ?? "left", count);

    const onLeft = Math.round((count * head.left.w) / room);

    return [...column("left", onLeft), ...column("right", count - onLeft)];
  };

  const seeded = (seed = 1) => {
    let state = seed >>> 0;

    return () => {
      state = (state + 0x6d2b79f5) >>> 0;

      let mixed = Math.imul(state ^ (state >>> 15), state | 1);

      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);

      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
  };

  const draw = (
    timeline,
    paths,
    {
      at = 0,
      duration = 0.6,
      stagger = 0.12,
      amount = 1,
      ease = "power2.inOut",
    } = {},
  ) => {
    const elements = gsap.utils.toArray(paths);
    const drawn = DRAW_LENGTH * (1 - amount);

    elements.forEach((path) => {
      path.setAttribute("pathLength", DRAW_LENGTH);
      path.style.strokeDasharray = `${DRAW_LENGTH} ${DRAW_GAP}`;
      path.style.strokeDashoffset = DRAW_HIDDEN;
    });

    return timeline.fromTo(
      elements,
      { strokeDashoffset: DRAW_HIDDEN },
      { strokeDashoffset: drawn, duration, stagger, ease },
      at,
    );
  };

  const countUp = (
    timeline,
    element,
    {
      from = 0,
      to,
      at = 0,
      duration = 1.2,
      format = (value) => String(Math.round(value)),
      ease = "power3.out",
    },
  ) => {
    const show = (value) => {
      element.textContent = format(Number(value));

      return value;
    };

    show(from);

    return timeline.fromTo(
      { value: from },
      { value: from },
      // WARNING: a renderer seeks with events suppressed, which skips onUpdate. A modifier runs on every
      // seek, so the text follows the timeline however the frame was reached.
      { value: to, duration, ease, modifiers: { value: show } },
      at,
    );
  };

  window.kit = {
    spoken,
    landings,
    splitWords,
    fit,
    layout,
    box,
    token,
    free,
    slots,
    seeded,
    draw,
    countUp,
  };
})();
