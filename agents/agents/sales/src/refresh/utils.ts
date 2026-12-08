import { linkedinKey } from "../leads/utils.js";
import { COMPARED_FIELDS } from "./constants.js";
import type { ListChanges, ListedPerson } from "./types.js";

const byProfile = (people: ListedPerson[]) =>
  new Map(
    people.map((person) => [
      linkedinKey(person.linkedinUrl) ?? person.linkedinUrl,
      person,
    ]),
  );

const positionOf = ({ title, company }: ListedPerson) => ({
  title: title ?? null,
  company: company ?? null,
});

export const compareLists = (
  previous: ListedPerson[],
  current: ListedPerson[],
): ListChanges => {
  const before = byProfile(previous);
  const after = byProfile(current);

  return {
    added: [...after]
      .filter(([key]) => !before.has(key))
      .map(([, person]) => person),
    removed: [...before]
      .filter(([key]) => !after.has(key))
      .map(([, person]) => person),
    updated: [...after].flatMap(([key, person]) => {
      const earlier = before.get(key);

      return earlier !== undefined &&
        COMPARED_FIELDS.some(
          (field) => (earlier[field] ?? null) !== (person[field] ?? null),
        )
        ? [
            {
              name: person.name,
              linkedinUrl: person.linkedinUrl,
              was: positionOf(earlier),
              now: positionOf(person),
            },
          ]
        : [];
    }),
  };
};
