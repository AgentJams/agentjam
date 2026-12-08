import type { BilledTask } from "@agentjam/lib-harness";
import { ZEROBOUNCE_VALIDATE_COST_CENTS } from "../costs/constants.js";
import { fetchJson } from "../shared/utils.js";
import { ZEROBOUNCE_VALIDATE_URL } from "./constants.js";
import type { EmailStatus, ZeroBounceResponse } from "./types.js";
import { emailStatusFromZeroBounce } from "./utils.js";

class Services {
  public isConfigured() {
    return Boolean(process.env.ZEROBOUNCE_API_KEY);
  }

  public async verify(email: string, task: BilledTask): Promise<EmailStatus> {
    const apiKey = process.env.ZEROBOUNCE_API_KEY;

    if (!apiKey) return "unknown";

    const query = new URLSearchParams({
      api_key: apiKey,
      email,
      ip_address: "",
    });

    const response = await fetchJson<ZeroBounceResponse>(
      `${ZEROBOUNCE_VALIDATE_URL}?${query}`,
    );

    if (response?.error) {
      throw new Error(`ZeroBounce refused the request: ${response.error}`);
    }

    task.incrementCost(ZEROBOUNCE_VALIDATE_COST_CENTS);

    return emailStatusFromZeroBounce(response?.status);
  }
}

export const VerificationServices = new Services();
