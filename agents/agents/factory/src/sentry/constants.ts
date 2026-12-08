export const MAX_SHOWN_FRAMES = 30;

export const SENTRY_PAGE_SIZE = 100;

export const MAX_EVENT_PAGES = 100;

export const MAX_RELEASE_PAGES = 10;

export const SENTRY_COUNT_FIELD = "count()";

export const SENTRY_ERRORS_DATASET = "errors";

// INVARIANT: Sentry names the page after this one in its Link header, as
// `<url>; rel="next"; results="true"; cursor="0:100:0"`, with results="false" on the last page.
export const NEXT_PAGE_LINK =
  /rel="next";\s*results="true";\s*cursor="([^"]+)"/;
