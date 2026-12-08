export const dayOf = (date: Date) => date.toISOString().slice(0, 10);

export const stampOf = (date: Date) =>
  // INVARIANT: the same form `res` stamps a quote with, which `res cite check --since` compares as text.
  `${date.toISOString().slice(0, 19)}Z`;
