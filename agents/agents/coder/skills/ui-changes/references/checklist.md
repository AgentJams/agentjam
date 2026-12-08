# What to check in an interface

## Structure and access

- Controls are the elements made for the job: a `button` for an action, an `a` with an `href` for navigation, a `label` tied to each input. A clickable `div` can't be reached by keyboard.
- Every image has `alt` text, empty when the image is decoration. A button that shows only an icon has an accessible name.
- Headings go in order without skipping levels, and the page has one main landmark.
- Everything works with the keyboard alone, in an order that follows the page, and the focused element is visibly marked. Don't remove an outline without replacing it.
- Text has enough contrast against its background, and color isn't the only thing telling two states apart.
- Content that updates on its own, such as a toast or a validation message, is announced to a screen reader.

## Forms

- Inputs have the right `type`, `name` and `autocomplete`, so browsers and password managers can fill them.
- An error appears next to its field, says how to fix it, and focus moves to the first one on submit.
- Pasting is allowed, and the submit control stays enabled until a request is in flight, then shows that it is.
- Placeholders are examples and never stand in for a label.

## Layout and content

- Long text, long words, empty lists and very long lists don't break the layout. Text truncates or wraps on purpose.
- Images and embeds have a width and a height, so the page doesn't jump as they load.
- The page works at a phone's width without scrolling sideways, and touch targets are large enough to hit.
- When the product has a dark theme, the change follows it.

## Motion

- Animation respects `prefers-reduced-motion`.
- Animate `transform` and `opacity`, which don't force layout, and name the properties instead of `transition: all`.
- Nothing moves without a reason the user can see.

## Behavior

- The address reflects what the page shows, such as its filters, tab and page, so a reload or a shared link lands in the same place.
- A destructive action asks first or can be undone.
- A long list is paged or virtualized instead of rendered whole.
- Dates, numbers and currency go through the platform's formatters with the user's locale.
