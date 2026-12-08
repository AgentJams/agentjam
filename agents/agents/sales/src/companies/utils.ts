import { NON_COMPANY_DOMAINS } from "./constants.js";

export const domainFromUrl = (url: string): string | undefined => {
  const withScheme = /^https?:\/\//i.test(url) ? url : `https://${url}`;

  try {
    return new URL(withScheme).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return undefined;
  }
};

export const isNonCompanyDomain = (domain: string) =>
  NON_COMPANY_DOMAINS.some(
    (nonCompany) => domain === nonCompany || domain.endsWith(`.${nonCompany}`),
  );
