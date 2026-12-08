import type { EmailStatus } from "./types.js";

export const emailStatusFromZeroBounce = (
  status: string | undefined,
): EmailStatus => {
  switch (status) {
    case "valid":
      return "valid";

    case "catch-all":
      return "catch_all";

    case "invalid":
      return "invalid";

    case "spamtrap":
    case "abuse":
    case "do_not_mail":
      return "risky";

    case undefined:
    default:
      return "unknown";
  }
};
