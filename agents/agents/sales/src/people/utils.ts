import type { SearchHit } from "../search/types.js";
import {
  AT_COMPANY,
  LINKEDIN_PROFILE_URL,
  LINKEDIN_TITLE_SUFFIX,
  TITLE_SEPARATOR,
} from "./constants.js";
import type { ParsedProfileTitle, PersonProfile } from "./types.js";

export const normalizeToken = (word: string) =>
  word
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");

const nameTokens = (name: string) =>
  name.split(/\s+/).map(normalizeToken).filter(Boolean);

export const namesMatch = (first: string, second: string) => {
  const firstTokens = nameTokens(first);
  const secondTokens = nameTokens(second);

  return (
    firstTokens.length > 0 &&
    firstTokens[0] === secondTokens[0] &&
    firstTokens.at(-1) === secondTokens.at(-1)
  );
};

export const parseProfileTitle = (pageTitle: string): ParsedProfileTitle => {
  const [name = "", ...rest] = pageTitle
    .replace(LINKEDIN_TITLE_SUFFIX, "")
    .split(TITLE_SEPARATOR)
    .map((part) => part.trim());

  const headline = rest.join(" - ") || undefined;

  if (rest.length >= 2) {
    return { name, headline, title: rest[0], company: rest.at(-1) };
  }

  const [title, company] = headline?.split(AT_COMPANY) ?? [];

  return { name, headline, title, company };
};

export const profileFromHit = ({
  url,
  title,
  person,
}: SearchHit): PersonProfile | undefined => {
  if (!LINKEDIN_PROFILE_URL.test(url)) return undefined;

  const parsed = parseProfileTitle(title);

  const currentJob =
    person?.workHistory?.find((job) => !job.dates?.to) ??
    person?.workHistory?.[0];

  return {
    name: person?.name ?? parsed.name,
    linkedinUrl: url,
    title: currentJob?.title ?? parsed.title,
    company: currentJob?.company?.name ?? parsed.company,
    location: person?.location ?? currentJob?.location ?? undefined,
    headline: parsed.headline,
  };
};

export const mentionsCompany = (profile: PersonProfile, company: string) => {
  const needle = normalizeToken(company);

  const haystack = [profile.company, profile.headline, profile.title]
    .map((field) => normalizeToken(field ?? ""))
    .join(" ");

  return needle !== "" && haystack.includes(needle);
};
