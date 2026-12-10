# Clips

When the requester asks for clips, such as a vertical teaser for social and a square recap, the edit is delivered as those clips instead of one video. You still edit one video, the whole base with its cut, shots and sound, and `vid assemble` cuts the clips from it. Without `clips.json` nothing changes and the edit is one video.

## Listing them

Write `clips.json` in the project, a list of up to six clips:

```json
[
  { "name": "teaser", "start": 4.2, "end": 31, "aspect": "9:16" },
  { "name": "recap", "start": 40, "end": 88, "aspect": "1:1", "focus": 0.4 },
  { "name": "full-talk", "start": 0, "end": 120 }
]
```

- `name` is lowercase letters, digits and dashes. The clip is delivered as `clip-<name>.mp4`.
- `start` and `end` are seconds of the base, the same times as shots and `vid words`. A clip runs at least a second, and clips may overlap.
- `aspect` is the clip's shape, from 1:4 to 4:1. Left out, the clip keeps the video's shape. A clip of another shape is the largest crop of that shape at full resolution: 608x1080 for 9:16 from 1920x1080 footage.
- `focus` places the crop. `"face"`, the default, follows the speaker's face smoothly, holding still while they sway and gliding when they move, so the frame never jitters. A number from 0 to 1 fixes the crop, from the left or top edge at 0 to the right or bottom at 1. A clip with no face near it is cropped from the middle, and `vid assemble` says so.

Choose spans that stand alone: start on a sentence that needs nothing before it, and end after a sentence lands, never mid-word. `vid words --from S --to E` shows where sentences begin and end.

## Graphics in a clip

A clip shows everything the video shows over its span, cropped to its shape. Graphics laid out for a wide frame lose their edges in a tall crop, so for a clip of another shape:

- Keep the video's graphics inside the crop, near the speaker, or
- Make graphics for the clip alone: `vid new <id> --start S --end E --clip <name>` makes an overlay shot at the clip's size inside its span, whose plate and faces are the footage as the clip crops it. Only that clip shows it, and the whole video never does. Build it like any shot, and brief its builder with the clip's shape: a 9:16 frame stacks things vertically and wants larger type.

A clip shot is always an overlay, has no frames of its own to cut out or treat, so `vid matte` and `vid plate` refuse it, and can't start from a starter that cuts the speaker out. If you move or remove a clip, move its shots with `vid new <id> --start S --end E --clip <name> --keep-page` or remove their folders, since `vid assemble` refuses a clip shot that no longer fits its clip.

## Finishing

- Only a full `vid assemble` cuts the clips, into `out/clips/<name>.mp4`; `--draft` writes only `out/draft.mp4`. Look at a clip with `vid strip out/clips/<name>.mp4 --frames 12`.
- Each clip's sound is mastered on its own, and `out/captions.srt`, when you wrote it, is re-timed into `out/clips/<name>.srt` for each clip it has words in, delivered as `clip-<name>.srt`.
- `vid gate` holds each clip to everything: its length, blank or frozen stretches and loudness, naming the clip in each problem. The whole video is then held only to its length, since it isn't delivered.
- The reviewer sees only the clips. A direction is met when a clip shows it, so give each direction a moment inside a clip, or a clip shot. A direction whose moment no clip covers will fail.
- A maximum length the requester set applies to each clip.
