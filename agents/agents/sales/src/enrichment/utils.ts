import { domainFromUrl } from "../companies/utils.js";
import type { PersonQuery } from "../people/types.js";
import { normalizeToken } from "../people/utils.js";
import type { EmailStatus } from "../verification/types.js";
import { DELIVERABLE_STATUS_RANK, MAX_EMAIL_GUESSES } from "./constants.js";
import type { EmailFinding, EnrichedPerson, PersonDetails } from "./types.js";

export const splitName = (name: string) => {
  const [fullName = ""] = name.replace(/\(.*?\)/g, " ").split(",");
  const words = fullName.trim().split(/\s+/).filter(Boolean);

  return {
    firstName: words[0] ?? "",
    lastName: words.length > 1 ? (words.at(-1) ?? "") : "",
  };
};

export const createRecord = ({
  companyDomain,
  ...query
}: PersonQuery): EnrichedPerson => ({
  ...query,
  ...splitName(query.name),
  companyDomain: companyDomain ? domainFromUrl(companyDomain) : undefined,
  email: null,
  alternateEmails: [],
  enrichmentTrace: [],
});

export const mergeDetails = (
  person: EnrichedPerson,
  details: PersonDetails,
) => {
  const entries = Object.entries(details) as [
    keyof PersonDetails,
    string | undefined,
  ][];

  for (const [field, value] of entries) {
    person[field] ||= value;
  }
};

export const joinLocation = (...parts: (string | null | undefined)[]) =>
  parts.filter(Boolean).join(", ") || undefined;

export const guessEmails = (
  firstName: string,
  lastName: string,
  domain: string,
) => {
  // INVARIANT: `firstName` and `lastName` both contain at least one letter, or the guesses aren't addresses.
  const first = normalizeToken(firstName);
  const last = normalizeToken(lastName);
  const [firstInitial = ""] = first;
  const [lastInitial = ""] = last;

  const localParts = [
    `${first}.${last}`,
    `${first}${last}`,
    `${firstInitial}${last}`,
    first,
    `${first}_${last}`,
    `${firstInitial}.${last}`,
    `${first}${lastInitial}`,
    `${last}.${first}`,
    `${last}${firstInitial}`,
    last,
  ];

  return [...new Set(localParts)]
    .slice(0, MAX_EMAIL_GUESSES)
    .map((localPart) => `${localPart}@${domain}`);
};

const rankOf = (status: EmailStatus) => DELIVERABLE_STATUS_RANK.indexOf(status);

export const finishRecord = (
  person: EnrichedPerson,
  findings: EmailFinding[],
): EnrichedPerson => {
  const [email = null, ...alternateEmails] = findings
    .filter(({ status }) => rankOf(status) !== -1)
    .filter(
      ({ address }, index, all) =>
        all.findIndex((finding) => finding.address === address) === index,
    )
    .toSorted((first, second) => rankOf(first.status) - rankOf(second.status));

  return { ...person, email, alternateEmails };
};

export const apolloEmailStatus = (
  status: string | null | undefined,
): EmailStatus | undefined => (status === "verified" ? "valid" : undefined);

export const prospeoEmailStatus = (
  status: string | null | undefined,
): EmailStatus | undefined => (status === "VERIFIED" ? "valid" : undefined);

export const hunterEmailStatus = (
  status: string | null | undefined,
): EmailStatus | undefined => {
  switch (status) {
    case "valid":
      return "valid";

    case "accept_all":
      return "catch_all";

    case "invalid":
      return "invalid";

    case null:
    case undefined:
    default:
      return undefined;
  }
};
