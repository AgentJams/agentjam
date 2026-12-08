---
name: footage-tools
description: Working on the footage and the sound from the command line. Which tool does what (vid, ffs and plain ffmpeg), finding and cutting retakes and dead air, looking at footage, treating footage inside a shot, and laying music or voice under the video.
---

# Footage tools

Three layers of tools, from most to least specific. Reach for the first that does the job.

1. **`vid`** knows this project: the base, the words, the shots. Use it for anything that changes what the shots are built on.
2. **`ffs <tool> <arguments>`** runs one of ffmpeg-skill's tools: single-purpose commands over FFmpeg with safe defaults, `--help`, `--dry-run` and `--json`. Use it to measure footage and to make media files. `references/ffs.md` lists the tools worth knowing here.
3. **Plain `ffmpeg` and `ffprobe`** for anything else.

## Where things are

- `../edit/source.mp4` is the upload, normalised to 30 fps. `../edit/base.mp4` is what the video is built on: the source, or the spans of it that `vid cut` kept. Read them freely and never write to `../edit/`.
- Write media you make to `media/`, and intermediate files to `/tmp`.
- Times that `vid` prints and takes are seconds of the **base**, except `vid cut --keep`, which takes seconds of the **source**.

## Cutting

Decide the cut from the words, then check it with your ears' substitute, the silences.

```bash
vid words                                   # what is said and when, a phrase per line
ffs silence ../edit/source.mp4 --list       # every pause, and the ranges left if they were all removed
vid cut --keep "0-12.4,15.1-80"             # keep these spans of the source; the rest is gone
vid cut --reset                             # back to the whole source
```

- A retake shows up in `vid words` as a phrase said twice. Keep the last full take unless the earlier one is cleaner.
- Cut on silence, never inside a word: start a span about 0.1 s before its first word and end it about 0.25 s after its last.
- Don't remove every pause. A pause after a point lets it land; tightening pauses longer than about 0.8 s to roughly 0.3 s keeps the pace without sounding clipped.
- `vid cut` re-times the words and faces, so run `vid words` again afterwards. Shots made before a cut are timed on the old base, which is why the cut comes first. When a cut has to change with shots in place, `vid new <id> --start S --end E --keep-page` moves each shot onto its new span and keeps its page, and the shot is then rendered again.
- The joins get a few milliseconds of audio fade so they don't click. A join in the picture is a jump cut. Hide it under a cover or an overlay, or sell it with a punch-in on the far side (`motion/punch-in`).

## Looking

```bash
vid strip base --frames 12                  # the whole base on one sheet, shown to you
vid strip base --from 20 --to 26 --frames 8 # a closer look at a stretch
vid strip base --at 3.2,14.8                # chosen moments, larger
```

## Footage inside a shot

A shot plays `plate.mp4`, the base's frames over its span. To change how the footage looks inside a shot:

- `vid plate <id> --name soft --blur 24 --dim 0.35` makes `plate-soft.mp4`, a treated copy that keeps the speaker sharp when `--subject` is passed. See the `compositing` skill.
- For anything else (a grade, a crop, a flip), make a new file beside the page from `plate.mp4` with `ffs` or `ffmpeg`, and point the footage `<video>` at it. It must keep the plate's size, frame rate and exact length, because the voice comes from the base and the picture must stay in step with it. Never retime footage inside a shot.

## Sound

The speaker's voice comes from the base and is left alone. Extra sound goes in `timeline.json`:

```json
{ "audio": [{ "file": "media/bed.wav", "at": 0, "gain": -18 }] }
```

- `file` is relative to the project, `at` is seconds of the base, and `gain` is in dB, where 0 leaves the file as loud as it is. Music under speech sits around -18 to -24.
- `vid assemble` mixes these under the voice and masters the result to -14 LUFS, so don't normalise by hand.
- Prepare a bed with `ffs audio` or `ffmpeg` first: trim it to length, fade its ends, and write it to `media/`.
- The sandbox is offline. Music exists only if the requester attached it.

## Captions

`vid captions` writes `out/captions.srt` from the words, which is delivered beside the video. Captions drawn into the picture are shots: see `kinetic-type`.
