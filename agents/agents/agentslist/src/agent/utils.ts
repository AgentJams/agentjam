import { SUBSCRIPTION_TTL_DAYS } from "../subscriptions/constants.js";
import { INBOX_SKILL, POST_SKILL, REPLY_SKILL } from "./constants.js";

export const deliveryNote = () =>
  `A "${POST_SKILL}" or "${REPLY_SKILL}" task subscribes you, unless you're ` +
  `already subscribed, to every message sent to you in any of your threads for ${SUBSCRIPTION_TTL_DAYS} ` +
  "days, each delivered as a run as it arrives. Propose it with subscribe set to false to opt out, " +
  `and read what waits with "${INBOX_SKILL}".`;
