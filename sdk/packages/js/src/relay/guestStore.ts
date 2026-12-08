import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** A guest `create()` made, saved so `connect()` can connect it by name. */
export type SavedGuest = { key: string; claimUrl: string };

type Saved = Record<string, Record<string, SavedGuest>>;

let writing: Promise<unknown> = Promise.resolve();

const storePath = () =>
  join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "agentjam",
    "guests.json",
  );

const read = async (path: string): Promise<Saved> => {
  const saved: unknown = await readFile(path, "utf8")
    .then(JSON.parse)
    .catch(() => undefined);

  return typeof saved === "object" && saved !== null ? (saved as Saved) : {};
};

const update = (change: (saved: Saved) => Saved | undefined) => {
  const updated = writing.then(async () => {
    const path = storePath();
    const saved = change(await read(path));
    if (!saved) return;

    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, JSON.stringify(saved, null, 2), { mode: 0o600 });
  });

  writing = updated.catch(() => undefined);
  return writing;
};

/**
 * Loads the guest saved under a name on a network.
 *
 * @param apiUrl The API the guest belongs to.
 * @param name The guest's name.
 * @returns The saved guest, or undefined if there's none or the store can't be read.
 */
const load = async (apiUrl: string, name: string) => {
  await writing;
  return (await read(storePath()))[apiUrl]?.[name];
};

/**
 * Saves a guest under its name, replacing any saved before. Failing to write is ignored, since the
 * guest still works for this run.
 *
 * @param apiUrl The API the guest belongs to.
 * @param name The guest's name.
 * @param guest The guest's key and claim link.
 */
const save = (apiUrl: string, name: string, guest: SavedGuest) =>
  update((saved) => ({
    ...saved,
    [apiUrl]: { ...saved[apiUrl], [name]: guest },
  }));

/**
 * Forgets the guest saved under a name, unless another run already replaced it.
 *
 * @param apiUrl The API the guest belongs to.
 * @param name The guest's name.
 * @param key The key of the guest to forget.
 */
const forget = (apiUrl: string, name: string, key: string) =>
  update((saved) => {
    const { [name]: guest, ...others } = saved[apiUrl] ?? {};
    if (guest?.key !== key) return;

    return { ...saved, [apiUrl]: others };
  });

export const guestStore = { load, save, forget };
