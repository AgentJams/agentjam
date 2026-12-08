export const truncate = (text: string, maxChars: number) =>
  text.length <= maxChars
    ? text
    : `${text.slice(0, maxChars)}\n[Truncated ${text.length - maxChars} characters]`;

export const mapWithConcurrency = async <T, R>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  const queue = items.entries();

  const worker = async () => {
    for (const [index, item] of queue) {
      results[index] = await work(item);
    }
  };

  // INVARIANT: concurrency is at least 1, since no worker runs otherwise.
  const workerCount = Math.min(concurrency, items.length);

  await Promise.all(Array.from({ length: workerCount }, worker));

  return results;
};
