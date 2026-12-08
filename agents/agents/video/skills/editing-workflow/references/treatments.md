# Treatments

Four ways a moment can look, from least to most intervention. Choose per moment, by what the viewer needs then.

## Speaker alone

Untouched footage, with no shot. Use it for the opening seconds, the close, personal or emotional lines, and as the rest between graphics. A stretch of it longer than about 8 seconds starts to feel unedited; a punch-in (`motion/punch-in`) is the lightest way to break it.

## Overlay

Graphics on top of the footage while the speaker stays fully visible.

- Make the shot with `vid new <id> --start S --end E --overlay` when the graphics only ever sit in front of the footage and the footage itself doesn't change. Only the graphics are rendered, over transparency, so overlays are the cheapest shots and may overlap full shots and each other.
- Make a full shot (no `--overlay`) when the footage itself must change under the graphics: dimmed, blurred, zoomed or moved aside.

Fits: a title or name, a key phrase, labels beside the speaker, a small chart in a panel, captions.

Starters: `kinetic-type/word-title`, `kinetic-type/captions`, `diagrams/label-field`, `diagrams/bars`.

## Behind the speaker

Type or shapes that sit between the speaker and their background, so the speaker crosses in front. It reads as expensive because it needs the speaker cut out, and it is the strongest treatment for a short headline of two to five words.

- Always a full shot. `vid new` cuts the speaker out when the starter layers the cutout; `vid matte <id>` does it for a shot made from another starter.
- Works when the speaker covers less than about half the frame and the words are large. See the `compositing` skill.

Starters: `compositing/title-behind`, `composition-authoring/behind-subject`.

## Cover

A full-frame graphic over the footage, while the voice carries on underneath.

- A full shot whose page lays a surface over the footage. Bring the surface in and out with a move (a wipe, a flood of colour, a scale-through) rather than a plain cut, unless the edit's language is hard cuts.
- Fits what the speaker can't show with their face: a process, a comparison, numbers, a list that must be seen together.
- Return to the speaker within 3 to 8 seconds, and before they make their next point.

Starters: `diagrams/flow`, and any starter with a surface added.

## Mixing

- One idea per shot. A shot that carries a title, a diagram and a stat is three shots.
- Neighbouring shots should differ in treatment or framing, so the cut between them reads as intended.
- A shot's span starts a beat before its first graphic lands and ends after its last has left: graphics that are cut off mid-exit look like mistakes. Give entrances about 0.3 s of lead and exits about 0.4 s of tail inside the span.
- Full shots can't overlap each other. Put two things that share a moment in one shot, or make one of them an overlay.
