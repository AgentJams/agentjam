export type EmailStatus =
  "valid" | "catch_all" | "unknown" | "risky" | "invalid";

export interface EmailVerification {
  email: string;
  status: EmailStatus;
}

export interface ZeroBounceResponse {
  status?: string;
  error?: string;
}
