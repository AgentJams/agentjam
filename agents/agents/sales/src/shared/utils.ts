export const fetchJson = async <T>(
  url: string,
  init: RequestInit = {},
  missingStatuses: number[] = [404],
): Promise<T | undefined> => {
  const response = await fetch(url, init);

  if (missingStatuses.includes(response.status)) return undefined;

  if (!response.ok) {
    throw new Error(
      `${init.method ?? "GET"} ${new URL(url).host} failed with ${response.status}`,
    );
  }

  return (await response.json()) as T;
};
