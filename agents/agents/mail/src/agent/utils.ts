import {
  ModelServices,
  SUPPORTED_MODELS,
  type SupportedModel,
} from "@agentjam/lib-models";
import type { Price } from "@agentjam/sdk";
import { z } from "zod";
import { MARKUP_BPS } from "./constants.js";

export const timetableScheduling = () =>
  "Propose it as a task to run it now, or as a schedule with a cron to run it on a timetable, such as " +
  '{"expression":"0 8 * * 1-5","timeZone":"Europe/Berlin"} for every weekday morning.';

export const accountChoice = () =>
  "When the user names a mailbox or a provider, set account to its address, or to `gmail` or `outlook`. " +
  "When they mean several mailboxes, such as all their email, propose one task or schedule per mailbox, each naming its account.";

export const costPlusPrice = (minAuthorizedCents: number): Price => ({
  model: "cost_plus",
  currency: "usd",
  markupBps: MARKUP_BPS,
  minAuthorizedCents,
});

export const readModelSetting = (
  name: string,
  defaultModel: SupportedModel,
) => {
  const setting = z
    .enum(SUPPORTED_MODELS)
    .safeParse(process.env[name] || defaultModel);

  if (!setting.success) {
    throw new Error(
      `${name} must be one of ${SUPPORTED_MODELS.join(", ")}, not "${process.env[name]}"`,
    );
  }

  if (!ModelServices.isConfigured(setting.data)) {
    throw new Error(
      `${name} is ${setting.data}, but its provider has no API key`,
    );
  }

  return setting.data;
};
