# Treated plates

`vid plate <id> --name <name> [options]` writes `plate-<name>.mp4` beside the page: the shot's footage with a treatment applied to its frames. Point the footage `<video>` at it, or stack it over the plain plate and fade it in.

| Option | Range | Effect |
| --- | --- | --- |
| `--blur R` | 0 to 80 pixels | Blurs the room. The speaker is left out of the blur, so none of them smears into the background |
| `--dim D` | 0 to 1 | Darkens towards black |
| `--desaturate D` | 0 to 1 | Removes colour; 1 is black and white |
| `--tint "#rrggbb:A"` | A from 0 to 1 | Washes a colour over the picture |
| `--subject` | flag | Puts the sharp, untreated speaker back on top, so only the room is treated |

A plate takes a few seconds to make. `--blur` and `--subject` need the cutout, and make it if the shot has none.

What the plate holds depends on the options:

- **With `--subject`**: a finished picture. The room is treated and the speaker is as they were. Use it as the footage by itself.
- **With `--blur` and no `--subject`**: the room alone, blurred, with the speaker's place filled in from around them. It is made to sit under the cutout, with type or shapes between the two. Without the cutout above it, the speaker is missing.
- **With neither**: the whole picture, speaker included, dimmed, desaturated or tinted.

## Recipes

| Look | Command | Use |
| --- | --- | --- |
| Soft room | `--blur 20 --subject` | The speaker stays sharp against a blurred room, like a wide lens. Calms a busy background behind labels |
| Spotlight | `--dim 0.5 --subject` | The room darkens and the speaker doesn't. Dramatic, and good behind bright type |
| Brand wash | `--desaturate 1 --tint "<surface or accent hex>:0.35" --subject` | The room turns to the brand's colour while the speaker keeps their own |
| Room for type | `--blur 24 --dim 0.3`, under the cutout | A soft, darker room with type between it and the sharp speaker |
| Mono | `--desaturate 1` | The whole picture in black and white, for a flashback or a quote |
| Receding picture | `--dim 0.45 --desaturate 0.4` | The whole picture steps back, speaker included, under a panel or diagram that should hold attention |

Use the tokens' hex values for a tint, so the wash matches the palette.

To blur the whole picture with the speaker in it, which no plate does, blur the plate with FFmpeg into a file beside the page:

```bash
ffmpeg -v error -y -i plate.mp4 -vf "gblur=sigma=24" -an -c:v libx264 -crf 14 -g 30 -pix_fmt yuv420p soft-all.mp4
```

## Using a plate

Replace the footage's source for the whole shot:

```html
<video id="plate" class="clip footage" src="plate-soft.mp4" data-start="0" data-duration="<seconds>" data-media-start="0" data-track-index="0" muted playsinline></video>
```

Or bring the treatment in and out during the shot, by stacking the treated plate over the plain one inside a wrapper and fading the wrapper:

```html
<video id="plate" class="clip footage" src="plate.mp4" ...></video>
<div id="treated" class="layer">
  <video class="clip footage" src="plate-soft.mp4" data-start="0" data-duration="<seconds>" data-media-start="0" data-track-index="1" muted playsinline></video>
</div>
```

```js
tl.fromTo("#treated", { opacity: 0 }, { opacity: 1, duration: 0.5, ease: "power2.out" }, 0.2);
tl.to("#treated", { opacity: 0, duration: 0.4, ease: "power2.inOut" }, DURATION - 0.5);
```

A shot that begins and ends on the plain plate cuts cleanly against its neighbours. One that starts already treated will jump at the cut, which is right only when the cut is meant to be felt.

## With the cutout

To soften the room and also put type behind the speaker, use a blurred plate made without `--subject` at the bottom, and the cutout above the type:

```
#front
#subject   cutout.webm (the sharp speaker)
#behind    type
#plate     plate-soft.mp4 (the room alone, blurred)
```

A plate made with `--subject` already has the speaker in it, so nothing can go between them and the room.

## Dimming without a plate

A plain darkening or colour wash doesn't need a plate at all. A `div` of the surface colour over the footage does it, animates freely and costs nothing:

```html
<div id="dim" style="position: absolute; inset: 0; background: var(--surface)"></div>
```

```js
tl.fromTo("#dim", { opacity: 0 }, { opacity: 0.4, duration: 0.5, ease: "power2.out" }, 0.2);
```

Put it in `#behind` to dim only the room, or in `#front` under the graphics to dim the speaker too. Reach for a plate when the footage needs blur, desaturation, or a treatment that spares the speaker without a cutout layer.
