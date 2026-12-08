# Captions

Captions put the speaker's words on screen as they are said, for people watching without sound. They are their own kind of type: small groups, replaced as the speech moves on.

## Two kinds

- **A captions file.** `vid captions` writes `out/captions.srt`, which is delivered beside the video and costs nothing. Use it when the requester asks for captions as a file, or doesn't say.
- **Captions in the picture.** Overlay shots made from `kinetic-type/captions`. Use them when the requester asks for captions on the video, burned in, or styled.

## Captioning a whole video

The starter builds its captions from the shot's own words, so a captions shot needs no writing, only checking. The director can make and render them without a builder:

```bash
vid new captions-1 --start 0 --end 22.4 --overlay --starter kinetic-type/captions
vid check captions-1 && vid snap captions-1 --frames 6 && vid render captions-1
```

- Split the video into stretches of up to about 20 seconds and make one overlay shot for each, breaking at pauses between sentences. Short shots render side by side and a mistake costs one stretch.
- Skip stretches where another shot already shows the words as a title, and stretches under a full-frame graphic that has its own text, unless the requester wants captions throughout.
- Edit the constants at the top of the page to restyle every shot the same way: `MAX_WORDS`, the font size, the distance from the bottom.

## Grouping

| Energy | Words per group |
| --- | --- |
| Fast, punchy, social | 2 to 3 |
| Conversational | 3 to 5 |
| Calm, formal | 4 to 6, or two lines |

- Break a group at a pause longer than about 0.3 s and at the end of a sentence, even if the group is short.
- One group on screen at a time. The old group is gone, in one frame, when the next begins.
- A group appears a frame or two before its first word and stays until the next group, or about 0.5 s after its last word.

## Marking the spoken word

Pick one and keep it for the whole video.

- **Appear as said** (the starter): each word arrives on its moment, with the current word in the accent colour and earlier words in ink.
- **Karaoke**: the whole group is visible, and the current word takes the accent colour or a highlight band.
- **Plain**: the group appears whole and nothing marks the word. Calm and unobtrusive.

## Placement and style

- Centred, 80 to 120 px from the bottom edge in a landscape frame. In a portrait frame, about a quarter of the way up, clear of where apps put their buttons.
- Never over the speaker's face. If the speaker's hands or a lectern sit where captions go, move the captions up or put a scrim behind them.
- 56 to 76 px on a 1080-pixel-tall frame, in a heavy weight. Display fonts in capitals suit punchy videos, and the body font in sentence case suits calm ones.
- Footage changes under captions, so they need their own contrast: a soft black `text-shadow`, or a pill of the surface colour behind the group.
- Captions use the spoken words. Don't correct, shorten or paraphrase them, though you may fix a word the transcript got wrong by editing `WORDS` in the page.
