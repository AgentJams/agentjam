# storyboard.md

The storyboard is the edit on one page. The builders never see it, so it is for you and for the requester, who receives it with the video. Write it before making shots and keep it true as the edit changes.

## Format

```markdown
# Storyboard

## Look
- Feel: <the feel in a few words, from the requester's words or the footage>
- Colour: <which token plays which role: surface, ink, accent>
- Type: <display font> for headlines, <body font> for everything else
- Motion: <easing family>, entrances about <N> s, exits about <N> s, <how graphics enter and leave>

## Cut
- Keep: <spans of the source kept, or "the whole source">
- Removed: <what was dropped and why>

## Shots
| id | span (s) | layer | starter | shows | moves | meets |
| --- | --- | --- | --- | --- | --- | --- |
| <id> | <start>-<end> | full / overlay | <skill/name> | <what the viewer sees, with the exact words on screen> | <how it arrives, holds and leaves> | <direction ids> |

## Whole video
- Captions: <none / burned in / captions.srt>
- Sound: <none / what is laid under, and where>

## Coverage
- <direction id>: <the shot or treatment that meets it>
```

## Rules

- Shot ids are short, lowercase and descriptive of content, with dashes: `opening-title`, `three-steps`. Builders and reviewers refer to them.
- Spans are in seconds of the base, as `vid words` prints them. Start from the word a graphic lands on, then widen: about 0.3 s before for the entrance, and to the end of the idea plus about 0.4 s for the exit.
- The Coverage list has one line for every direction in `brief.json`, and none may be empty. A direction that no shot can meet is named here and in `unmet` when you finish, with the reason.
- Rewrite the row when a shot changes. A stale storyboard misleads the requester.
