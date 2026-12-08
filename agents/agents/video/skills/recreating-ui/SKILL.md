---
name: recreating-ui
description: Rebuilding an interface or a component from its code, screenshots or a recording so the video shows it faithfully. Reading what was sent, carrying its colours and type into tokens.css, porting React, Tailwind and animation-library code to one GSAP timeline, and staging the result for the camera. Read when a request recreates or animates something from reference/ or from screenshots.
---

# Recreating UI

When the requester sends the code of an interface, a screenshot of it or a recording, the video should show that interface, not something like it. The reference is the spec: its structure, sizes, colours, type and motion carry over as they are, and the craft goes into staging it for the camera.

## What you are given

- `reference/` holds code and markup as the requester sent it: components, stylesheets, SVG, and Markdown that explains them, such as which files matter and how the parts fit together. On a canvas it also holds recordings of the interface.
- `media/` holds screenshots. They show what the code renders, so a screenshot settles any doubt about what the code means.
- Nothing can be installed or fetched. The code is read and ported by hand into a shot's page, never run.

## As the director

1. Read every file in `reference/` before the storyboard. Look at the screenshots with `view` and at a recording with `vid strip reference/<file> --frames 12`.
2. Decide what the video shows of the interface: the whole screen, one component, or a sequence of states. Write each state into storyboard.md with what changes between them.
3. Carry the interface's palette into `tokens.css`: a token for each colour the reference uses, named for its role. When the requester also asked for colours, theirs lead and the reference's fill the roles they leave open. `vid check` refuses any colour tokens.css doesn't name.
4. Choose the studio fonts closest to the reference's (`vid fonts`). Inter stands in for most interface sans-serifs.
5. In `buildShots`, list in each shot's references the files it recreates, and say in its brief which part of them it shows and in which state.

## As a builder

- **Port, don't paraphrase.** Rebuild the component's markup as static HTML with the same nesting, then turn its styles into CSS. A Tailwind class or a styled-components rule becomes the property it stands for. `references/porting.md` has the conversions.
- **Keep its proportions.** Build the component at its own pixel sizes inside a wrapper the size of the viewport it was designed for, then fit the wrapper to the frame with one `scale`. Everything inside keeps the ratios the designer chose.
- **Inline the data.** Props, fixtures and sample data become constants in the page. A list rendered from an array is written out from that array.
- **Copy SVG as it is,** swapping its colours for tokens.
- **States become times.** What changes on hover, on click or when data arrives becomes tweens on the timeline at the moments the storyboard gives.
- **Motion comes over as tweens.** CSS transitions, keyframes and animation-library props become `fromTo` tweens on the one timeline, with the reference's durations and the closest GSAP ease. The renderer seeks to each frame, so nothing may animate on its own.
- **Layouts computed at runtime are computed once.** A graph laid out by a force simulation, or positions measured after render, are worked out while the page loads, in `kit.layout`, and the timeline animates between the results.

## Staging it

A faithful copy still needs direction. Frame the part that matters, let the camera move with a slow `scale` and pan on a wrapper, dim what isn't the subject, and give each state change room to read. The interface stays exactly as built; only what's around it is invented.
