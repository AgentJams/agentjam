# Changing an edit, and asking about one

## A follow-up on a delivered edit

When the prompt says the instructions follow up on an earlier edit, the project is that edit: its cut is applied, every shot has its page and its render, and `out/final.mp4` is the video the requester already has. The request is a change to that video.

1. Look first. `vid strip final --frames 16` shows the video they have, `storyboard.md` and `notes.md` say why it is the way it is, and `vid status` lists the shots.
2. Read the ledger. Directions the earlier edit met keep their verdict, the new request's directions are open, and directions the requester withdrew are listed in the prompt for you to undo.
3. Change the least that meets the request. A shot nobody asked about keeps its render, so the follow-up costs only the shots it touches.
4. Send a shot that must change to `buildShots` with a brief that says what to change and what to keep. The builder starts from the page as it stands.
5. Update `storyboard.md` as you go, so the project still describes the video.

What changes more than one shot:

- **The look.** Change `tokens.css` and every shot that links it is stale, and renders again with `vid render <id>`. Run them in one bash call, then look at each: a new colour or font can break a layout that fitted the old one.
- **The cut.** After `vid cut`, every shot is timed on the old base. Move each with `vid new <id> --start S --end E --keep-page`, find its new span with `vid words --find`, then render it again. A shot whose words were cut out is removed with `rm -r shots/<id>`.
- **Whole-video treatments.** Captions and `timeline.json` are yours to redo. `vid captions` rewrites `out/captions.srt` from the words as they now stand.

A verdict stands until its shot changes, so `finish` judges only what the follow-up touched and what it added.

## Asking the requester

The `ask` tool exists only when the requester chose to be consulted, and it can be used a small number of times. The sandbox is paused while you wait, so call it alone, with nothing else in the same step.

- **The plan.** Ask once `storyboard.md` is written and before any shot is built, when a change still costs nothing. Send `storyboard.md` with the question.
- **The video.** If you can ask again, show a draft before finishing: `vid assemble --draft --skip-unrendered`, then send `out/draft.mp4`.

Write the question for someone who hasn't seen the project: what the edit will do in two or three sentences, then the one thing you want them to confirm or choose. A question they can answer with "yes" gets answered.

Their reply comes back with the directions it added or withdrew, which are already in `brief.json`. Bring `storyboard.md` in line with them before building, and `tokens.css` if they changed the look. If nobody replies, carry on as planned: the plan was already your best reading of what they asked.
