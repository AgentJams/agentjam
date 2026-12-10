---
name: ui-changes
description: Build or change a web interface within the repository's design system, check it in a real browser with dev shot, which screenshots the page and reports its console errors and failed requests, and leave before and after screenshots, and a recording when the change moves, for the requester. Use when a task changes what a page looks like or how it behaves.
---

# UI Changes

## Workflow

See the page with your change, and show it beside the page as the base branch has it:
1. Find how the app runs with `dev detect`, the README and the package's scripts. Start it in the background with its output in a log file, such as `npm run dev > /tmp/app.log 2>&1 &`, and wait for it with `curl -sf --retry 30 --retry-connrefused --retry-delay 1 <url>` rather than a fixed sleep.
2. Read how the interface is built: its components, its tokens for color, spacing and type, and how it names things. Use them, and don't bring in a new library or a one-off style where a component already exists.
3. Make the change.
4. Take the changed page with `dev shot <url> --name <page>-after`, where `<page>` is a short name for the page, such as `checkout`. Add `--wait-for <selector>` when the content loads late, `--full-page` for a long page, and `--width 390 --height 844` for a phone.
5. Read what the command printed, since a console error, an uncaught exception or a failed request it lists is a bug to fix. Then open the PNG it saved under `/home/user/task/shots/` with your read tool and look at it.
6. Walk the states the change has: empty, loading, error, long text, many items, a narrow screen, and the keyboard alone.
7. When the change moves, such as an animation, a transition or a flow across steps, record it with `dev record <url> --name <page>-demo --seconds <n>`, which records up to 60 seconds once the page settles.
8. Take the before shot, as the next section says, once the page is right.
9. Stop every server you started when you're done.

`references/checklist.md` lists what to look for in the screenshots and the markup.

## The before shot

The before shot shows the page as the base branch has it, so it comes from a checkout of the base branch and never from your own checkout with the change undone:
1. Check the base branch out beside your work with `git worktree add --detach /tmp/baseline origin/<base>`.
2. Install what it needs in `/tmp/baseline`, and start it as you started your own, on another port and with its own log file.
3. Take the same page with the same options: `dev shot <url on that port> --name <page>-before`.
4. Stop that server, and remove the checkout with `git worktree remove --force /tmp/baseline`.

When the base branch can't show the page, such as when it doesn't build, or the page is new, go on without the before shot and say why in your summary. A missing before shot never fails the task: the report says which page has none.

## What the requester gets

The PNG files in `/home/user/task/shots/` are delivered to the requester with your report, in name order: at most 8 of them, each at most 4 MiB. So:
- Name a pair `<page>-before` and `<page>-after`, which the report lists as one page before and with the change.
- Keep only the shots worth showing. Take a retake under the same name, so it replaces the earlier one, and delete a shot you took only to look at with `rm`.
- Prefer the default viewport to `--full-page` when the whole page isn't the point, since a very long page can pass the size limit and then isn't delivered.

The WebM videos in `/home/user/task/recordings/` are delivered with them: at most 2, each at most 200 MiB. Record only what a still can't show, and delete a take you don't want delivered.

## Design

When the task leaves the look open:
- Take the layout, spacing and type from the pages next to it, so the new one reads as part of the same product.
- Give the page one clear order: what matters most is largest or first, and one action stands out.
- Leave out decoration that carries no information, such as gradients, shadows and animation added for their own sake.

## Rules

While changing an interface:
- Never report a page as working from the code alone. Say what the screenshot showed.
- When the app can't run in the sandbox, such as when it needs a service you can't reach, say so in your summary and say what you checked instead.
- Test the behavior with the repository's own component or end-to-end tests where it has them. A screenshot shows one moment and doesn't replace them.
