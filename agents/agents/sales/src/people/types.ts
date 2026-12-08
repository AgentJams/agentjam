export interface PersonQuery {
  name: string;
  company?: string | undefined;
  companyDomain?: string | undefined;
  linkedinUrl?: string | undefined;
  title?: string | undefined;
  location?: string | undefined;
}

export interface PersonProfile {
  name: string;
  linkedinUrl: string;
  title?: string | undefined;
  company?: string | undefined;
  location?: string | undefined;
  headline?: string | undefined;
}

export interface ParsedProfileTitle {
  name: string;
  headline?: string | undefined;
  title?: string | undefined;
  company?: string | undefined;
}
