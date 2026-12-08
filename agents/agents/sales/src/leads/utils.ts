import { profileFromHit } from "../people/utils.js";
import type { SearchHit } from "../search/types.js";
import {
  LEADS_DIR,
  LINKEDIN_PROFILE_SLUG,
  MAX_SLUG_CHARS,
  SNIPPET_CHARS,
} from "./constants.js";
import type { Lead, ReadRows } from "./types.js";

export const linkedinKey = (url: string) => {
  const slug = LINKEDIN_PROFILE_SLUG.exec(url)?.[1];

  if (slug === undefined) return undefined;

  try {
    return decodeURIComponent(slug).toLowerCase();
  } catch {
    return slug.toLowerCase();
  }
};

export const slugOf = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_CHARS)
    .replace(/-+$/, "") || "search";

export const numberedFile = (
  directory: string,
  index: number,
  name: string,
  extension: string,
) =>
  `${directory}/${String(index).padStart(3, "0")}-${slugOf(name)}.${extension}`;

export const searchFile = (index: number, query: string) =>
  numberedFile(LEADS_DIR, index, query, "jsonl");

export const toJsonl = (rows: object[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

export const fromJsonl = (text: string, file: string): ReadRows => {
  const rows: unknown[] = [];
  const lines = text.split("\n");

  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;

    try {
      rows.push(JSON.parse(line));
    } catch {
      return {
        rows: [],
        problem: `Line ${index + 1} of ${file} isn't JSON. Each line holds one JSON object.`,
      };
    }
  }

  return { rows, problem: undefined };
};

export const leadFromHit = (
  hit: SearchHit,
  query: string,
): Lead | undefined => {
  const profile = profileFromHit(hit);
  const text = hit.text.replace(/\s+/g, " ").trim().slice(0, SNIPPET_CHARS);

  return profile && { query, ...profile, text: text || undefined };
};

export const leadLine = ({ name, title, company, location }: Lead) =>
  `${name}: ${[title, company].filter(Boolean).join(" at ") || "no title"}${location ? ` (${location})` : ""}`;
