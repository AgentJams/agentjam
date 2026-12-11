import {
  constructMeteredPrice,
  constructModelRates,
  type TypicalCents,
} from "@agentjam/lib-costs";
import {
  ModelServices,
  SUPPORTED_MODELS,
  type SupportedModel,
} from "@agentjam/lib-models";
import { z } from "zod";
import { DEFAULT_MAIL_MODEL, MAIL_PRICE_NOTE } from "./constants.js";

export const timetableScheduling = () =>
  "Propose it as a task to run it now, or as a schedule with a cron to run it on a timetable, such as " +
  '{"expression":"0 8 * * 1-5","timeZone":"Europe/Berlin"} for every weekday morning.';

export const accountChoice = () =>
  "When the user names a mailbox or a provider, set account to its address, or to `gmail` or `outlook`. " +
  "When they mean several mailboxes, such as all their email, propose one task or schedule per mailbox, each naming its account.";

export const constructMailPrice = (
  holdCents: number,
  typicalCents: TypicalCents,
  model: SupportedModel = DEFAULT_MAIL_MODEL,
) =>
  constructMeteredPrice({
    holdCents,
    rates: constructModelRates(model),
    typicalCents,
    note: MAIL_PRICE_NOTE,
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
