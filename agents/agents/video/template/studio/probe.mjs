/**
 * Reads what a shot's composition shows at given times: every piece of text with where it sits, how
 * much of it is visible, whether a clip cuts into its letters, its colour, font and which footage is
 * stacked over it, and every colour painted by a background, border, gradient or SVG shape. It prints
 * that as JSON for check.py.
 *
 * The page is served from the shot's folder on a loopback port with HyperFrames' own runtime added,
 * so `window.__player.renderSeek` puts it in the state a render captures at that time.
 *
 * Usage: node probe.mjs <shot directory> <width> <height> <seconds,seconds,...>
 */
import { readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join, normalize } from "node:path";

const READY_TIMEOUT_MS = 20_000;
const MAX_PAINTS = 400;
const CUT_SLACK = { pixels: 2, em: 0.02 };

const CONTENT_TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff2": "font/woff2",
};

const [directory, width, height, times] = process.argv.slice(2);
const hyperframesRoot = process.env.HYPERFRAMES_ROOT;

const puppeteer = createRequire(join(hyperframesRoot, "package.json"))(
  "puppeteer-core",
);

const runtime = await readFile(
  join(hyperframesRoot, "dist/hyperframe.runtime.iife.js"),
  "utf8",
);

const serve = async (request, response) => {
  const path = decodeURIComponent(
    new URL(request.url, "http://localhost").pathname,
  );

  if (path === "/__runtime.js") {
    response.writeHead(200, { "content-type": "text/javascript" }).end(runtime);

    return;
  }

  try {
    const file = await realpath(
      join(directory, normalize(path === "/" ? "/index.html" : path)),
    );

    const body = await readFile(file);
    const page = path === "/" || path === "/index.html";

    response
      .writeHead(200, {
        "content-type":
          CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
      })
      .end(
        page
          ? body
              .toString("utf8")
              .replace(
                "</body>",
                '<script src="/__runtime.js"></script></body>',
              )
          : body,
      );
  } catch {
    response.writeHead(404).end();
  }
};

const server = createServer((request, response) => {
  void serve(request, response);
});

/**
 * Runs in the page: lists the text and the painted colours the composition shows right now.
 *
 * @param limits maxPaints: the most painted colours to list. cutSlack: how far letters may reach
 * past a box that clips them before they count as cut, in pixels and in ems of their size.
 * @return The texts in document order and the paints, with boxes in frame pixels.
 */
/* oxlint-disable unicorn/consistent-function-scoping -- page.evaluate sends this function to the page as its source, so every helper it calls must be defined inside it */
const inspect = ({ maxPaints, cutSlack }) => {
  const frame = {
    left: 0,
    top: 0,
    right: window.innerWidth,
    bottom: window.innerHeight,
  };

  const canvas = document
    .createElement("canvas")
    .getContext("2d", { willReadFrequently: true });

  const resolved = new Map();

  const resolve = (color) => {
    if (!resolved.has(color)) {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = "rgba(0, 0, 0, 0)";
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);

      // INVARIANT: a canvas hands its pixels back without the alpha multiplied in, so these are the colour's own channels.
      const [red, green, blue, alpha] = canvas.getImageData(0, 0, 1, 1).data;

      resolved.set(color, {
        hex: `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`,
        alpha: Number((alpha / 255).toFixed(2)),
      });
    }

    return resolved.get(color);
  };

  const intersect = (a, b) => ({
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  });

  const area = (box) =>
    Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);

  const fillsFrame = (box) => area(intersect(box, frame)) >= area(frame);

  const name = (element) =>
    element.tagName.toLowerCase() +
    (element.id ? `#${element.id}` : "") +
    [...element.classList]
      .slice(0, 2)
      .map((item) => `.${item}`)
      .join("");

  const state = (element) => {
    let opacity = 1;
    let clip = frame;
    let bleeds = false;
    let filled = false;

    for (
      let node = element;
      node instanceof Element;
      node = node.parentElement
    ) {
      const style = getComputedStyle(node);

      if (style.display === "none" || style.visibility === "hidden")
        return { opacity: 0, clip, bleeds, filled };

      opacity *= Number(style.opacity);
      bleeds ||= node.hasAttribute("data-bleed");

      filled ||=
        style.backgroundClip.includes("text") &&
        style.backgroundImage !== "none";

      if (node !== element && style.overflow !== "visible")
        clip = intersect(clip, node.getBoundingClientRect());
    }

    return { opacity, clip, bleeds, filled };
  };

  const clipping = (style) => {
    // WARNING: overflow is left out because HyperFrames' own check already reports text that an overflow clips.
    if (/^inset\((?![^)]*-\d)/.test(style.clipPath)) return "clip-path";

    if (style.maskImage !== "none" && style.maskClip !== "no-clip")
      return "mask-image";

    if (style.backgroundClip.includes("text")) return "background-clip: text";

    return undefined;
  };

  const placement = (style) => {
    const matrix = new DOMMatrixReadOnly(style.transform);

    return {
      moved:
        !matrix.isIdentity ||
        [style.translate, style.rotate, style.scale].some(
          (value) => value !== "none",
        ),
      turned:
        !matrix.is2D ||
        Math.abs(matrix.b) > 0.001 ||
        Math.abs(matrix.c) > 0.001 ||
        style.rotate !== "none",
    };
  };

  const letters = (text, style, lines) => {
    const shown =
      { uppercase: text.toUpperCase(), lowercase: text.toLowerCase() }[
        style.textTransform
      ] ?? text;

    canvas.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;

    const metrics = canvas.measureText(shown);

    const scale =
      lines[0].height /
      (metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent);

    return {
      top:
        lines[0].top +
        (metrics.fontBoundingBoxAscent - metrics.actualBoundingBoxAscent) *
          scale,
      bottom:
        lines.at(-1).top +
        (metrics.fontBoundingBoxAscent + metrics.actualBoundingBoxDescent) *
          scale,
      scale,
    };
  };

  /**
   * Finds the box that cuts into a text's letters: its own element or one around it that clips to
   * its own edges and stops short of the letters' tops or tails. Letters fill more height than the
   * line they sit on when the line-height is tight, so a clip the size of the line cuts them.
   *
   * @param element The element holding the text.
   * @param ink The top and bottom of the text's letters in frame pixels, and the scale they are shown at.
   * @param size The text's font size.
   * @return The side cut, by how many pixels, by which element, how it clips, and the padding in
   * ems that box needs on that side to clear the letters, or undefined when nothing cuts the
   * letters, they are turned, or they are marked to bleed.
   */
  const cutBy = (element, ink, size) => {
    let found;
    let resting = true;

    for (
      let node = element;
      node instanceof Element;
      node = node.parentElement
    ) {
      const style = getComputedStyle(node);
      const { moved, turned } = placement(style);

      if (turned || node.hasAttribute("data-bleed")) return undefined;

      const how = resting && !found ? clipping(style) : undefined;
      const box = node.getBoundingClientRect();
      const over = { top: box.top - ink.top, bottom: ink.bottom - box.bottom };
      const side = over.bottom >= over.top ? "bottom" : "top";

      if (
        how &&
        !fillsFrame(box) &&
        over[side] > Math.max(cutSlack.pixels, cutSlack.em * size)
      ) {
        const padding = parseFloat(
          side === "bottom" ? style.paddingBottom : style.paddingTop,
        );

        const needs =
          (padding + over[side] / ink.scale) / parseFloat(style.fontSize);

        found = {
          side,
          pixels: Math.round(over[side]),
          by: name(node),
          how,
          needs: Number(needs.toFixed(3)),
        };
      }

      // WARNING: text that has moved inside a box is on its way in or out, so that box and those around it are meant to cut it.
      resting &&= !moved;
    }

    return found;
  };

  const footageOver = (element, box) => {
    const stack = document.elementsFromPoint(
      (box.left + box.right) / 2,
      (box.top + box.bottom) / 2,
    );

    const depth = stack.findIndex(
      (item) =>
        item === element || element.contains(item) || item.contains(element),
    );

    return stack
      .slice(0, depth < 0 ? stack.length : depth)
      .filter((item) => item.tagName === "VIDEO")
      .map((item) => (item.getAttribute("src") ?? "").split("/").pop());
  };

  const texts = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent.trim();
    const element = node.parentElement;

    if (!text || element.closest("script, style, noscript, template")) continue;

    const range = document.createRange();

    range.selectNodeContents(node);

    const box = range.getBoundingClientRect();
    const lines = [...range.getClientRects()];
    const { opacity, clip, bleeds, filled } = state(element);
    const style = getComputedStyle(element);

    const paint =
      style.webkitTextFillColor && style.webkitTextFillColor !== style.color
        ? style.webkitTextFillColor
        : style.color;

    const color = resolve(paint);

    texts.push({
      text,
      element: name(element),
      opacity: Number((opacity * (filled ? 1 : color.alpha)).toFixed(2)),
      shown: area(box)
        ? Number((area(intersect(box, clip)) / area(box)).toFixed(2))
        : 0,
      inFrame: area(box)
        ? Number((area(intersect(box, frame)) / area(box)).toFixed(2))
        : 0,
      bleeds,
      box: [box.left, box.top, box.right, box.bottom].map(Math.round),
      color: color.hex,
      font: style.fontFamily
        .split(",")[0]
        .trim()
        .replace(/^["']|["']$/g, ""),
      size: Math.round(parseFloat(style.fontSize)),
      weight: Number(style.fontWeight),
      cut: lines.length
        ? cutBy(
            element,
            letters(text, style, lines),
            parseFloat(style.fontSize),
          )
        : undefined,
      under: opacity > 0 && area(box) ? footageOver(element, box) : [],
    });
  }

  const paints = new Map();

  const note = (color, kind, element) => {
    const { hex, alpha } = resolve(color);

    if (alpha < 0.05 || paints.size >= maxPaints) return;

    const key = `${hex} ${kind}`;

    if (!paints.has(key))
      paints.set(key, { color: hex, kind, element: name(element) });
  };

  for (const element of document.body.querySelectorAll("*")) {
    if (
      element.closest("script, style, noscript, template, defs") ||
      element.tagName === "VIDEO"
    )
      continue;

    const box = element.getBoundingClientRect();

    if (!area(intersect(box, frame)) || state(element).opacity < 0.05) continue;

    const style = getComputedStyle(element);

    if (
      element instanceof SVGGeometryElement ||
      element.tagName === "text" ||
      element.tagName === "tspan"
    ) {
      if (style.fill !== "none" && Number(style.fillOpacity) > 0.05)
        note(style.fill, "fill", element);

      if (style.stroke !== "none" && parseFloat(style.strokeWidth) > 0)
        note(style.stroke, "stroke", element);

      continue;
    }

    note(style.backgroundColor, "background", element);

    for (const stop of style.backgroundImage.match(
      /rgba?\([^)]+\)|#[0-9a-f]{3,8}\b/gi,
    ) ?? [])
      note(stop, "gradient", element);

    for (const side of ["Top", "Right", "Bottom", "Left"]) {
      if (
        parseFloat(style[`border${side}Width`]) > 0 &&
        style[`border${side}Style`] !== "none"
      ) {
        note(style[`border${side}Color`], "border", element);
      }
    }
  }

  return { texts, paints: [...paints.values()] };
};
/* oxlint-enable unicorn/consistent-function-scoping */

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const browser = await puppeteer.launch({
  executablePath: process.env.VID_CHROME,
  args: [
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--autoplay-policy=no-user-gesture-required",
  ],
});

try {
  const page = await browser.newPage();
  const errors = [];

  page.on("pageerror", (error) => errors.push(String(error.message ?? error)));

  // WARNING: the browser aborts its first request for a long video to ask for it again in ranges, which is not a failure.
  page.on("requestfailed", (request) => {
    if (request.failure()?.errorText !== "net::ERR_ABORTED")
      errors.push(`could not load ${new URL(request.url()).pathname}`);
  });

  page.on("response", (response) => {
    if (response.status() === 404)
      errors.push(`${new URL(response.url()).pathname} does not exist`);
  });

  await page.setViewport({ width: Number(width), height: Number(height) });

  await page.goto(`http://127.0.0.1:${server.address().port}/`, {
    waitUntil: "load",
  });

  const ready = await page
    .waitForFunction(() => window.__playerReady === true, {
      timeout: READY_TIMEOUT_MS,
    })
    .then(() => true)
    .catch(() => false);

  const samples = [];

  for (const time of ready ? times.split(",").map(Number) : []) {
    await page.evaluate((seconds) => window.__player.renderSeek(seconds), time);

    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );

    samples.push({
      time,
      ...(await page.evaluate(inspect, {
        maxPaints: MAX_PAINTS,
        cutSlack: CUT_SLACK,
      })),
    });
  }

  console.log(JSON.stringify({ ready, errors: [...new Set(errors)], samples }));
} finally {
  await browser.close();
  server.close();
}
