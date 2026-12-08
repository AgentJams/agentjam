# ffs: ffmpeg-skill's tools

`ffs <tool> <arguments>` runs one tool. Every tool takes `--help`, most take `-o <output>`, `--dry-run` to print the FFmpeg command without running it, and `--json` for a machine-readable result. A tool refuses to overwrite its input and checks what it wrote.

Run `ffs <tool> --help` before first use: it prints worked examples.

## Measuring

| Tool | Use it to | Example |
| --- | --- | --- |
| `probe` | Read a file's size, frame rate, length, codecs and audio | `ffs probe ../edit/source.mp4 --compact` |
| `silence` | List the pauses, and the ranges left if they were removed | `ffs silence ../edit/source.mp4 --list --min-silence 0.8` |
| `scenes` | Find camera cuts and the loudest stretches | `ffs scenes ../edit/source.mp4` |
| `loudness` | Measure loudness without changing anything | `ffs loudness media/bed.wav --measure-only` |
| `look` | Make a contact sheet or single frames of any file, or compare two | `ffs look media/clip.mp4 -o /tmp/sheet.png` |

Open an image a tool wrote with the `view` tool.

`ffs silence` only reports when given `--list`. Without it, it writes a new file with the pauses removed, which this project never needs: pass the ranges you choose to `vid cut --keep` instead, so the words and faces stay in step.

## Making media

| Tool | Use it to | Example |
| --- | --- | --- |
| `audio` | Trim, fade, clean up or extract sound | `ffs audio media/song.mp3 --fade-in 0.5 --fade-out 2 -o media/bed.wav` |
| `cut` | Take a span out of a media file | `ffs cut media/song.mp3 --start 12 --end 42 -o media/bed.mp3` |
| `color` | Correct or grade a clip | `ffs color shots/<id>/plate.mp4 --correct --contrast 1.1 --saturation 0.9 -o shots/<id>/graded.mp4` |
| `crop` | Crop a clip to a region | `ffs crop media/broll.mp4 --x 0 --y 0 --width 1280 --height 720 -o media/broll-crop.mp4` |
| `fit` | Fit a clip to another shape or size by padding, cropping or blurring its edges | `ffs fit media/broll.mp4 --aspect 16:9 --fit crop --width 1920 -o media/broll-wide.mp4` |
| `denoise` | Reduce picture noise in a clip | `ffs denoise media/broll.mp4 -o media/broll-clean.mp4` |

## What not to use them for

- Anything that changes the length or timing of the base: removing silence, speed ramps, freezes, joins. The words, the faces and every shot are timed on the base. Change its length only with `vid cut`.
- Final export, loudness mastering and overlays onto the finished video. `vid assemble` does these.
- Captions and titles. Those are shots.

## Plain ffmpeg

For what no tool covers. Keep `-v error -y`, write to `media/` or `/tmp`, and for a clip a shot will play, keep the plate's frame rate and frame count:

```bash
ffmpeg -v error -y -i shots/<id>/plate.mp4 -vf "hflip" -an -c:v libx264 -crf 14 -g 30 -pix_fmt yuv420p shots/<id>/flipped.mp4
```
