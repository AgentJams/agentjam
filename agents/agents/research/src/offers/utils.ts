import { errorMessage } from "@agentjam/lib-errors";
import type { SupportedModel } from "@agentjam/lib-models";
import { isIntervalAtLeast } from "@agentjam/sdk";
import { DIGEST_SKILL_NAME, MONITOR_SKILL_NAME } from "../agent/constants.js";
import { MIN_DIGEST_INTERVAL_MINUTES } from "../digests/constants.js";
import {
  MAX_MONITORED_URLS,
  MIN_MONITOR_INTERVAL_MINUTES,
} from "../monitors/constants.js";
import { CRON_FIELDS, MAX_WATCH_CHARS, OFFER_HEADING } from "./constants.js";
import type { Offer } from "./types.js";

const MIN_INTERVAL_MINUTES: Record<Offer["skill"], number> = {
  monitor: MIN_MONITOR_INTERVAL_MINUTES,
  digest: MIN_DIGEST_INTERVAL_MINUTES,
};

const watched = ({ watch }: Offer) =>
  watch.replace(/\s+/g, " ").replaceAll("`", "'").trim();

const cronProblems = ({ skill, cron }: Offer) => {
  const minutes = MIN_INTERVAL_MINUTES[skill];

  if (cron.trim().split(/\s+/).length !== CRON_FIELDS)
    return [`The cron "${cron}" doesn't have ${CRON_FIELDS} fields`];

  try {
    return isIntervalAtLeast({ expression: cron }, minutes * 60_000)
      ? []
      : [
          `The cron "${cron}" runs more often than every ${minutes} minutes, the most a ${skill} may`,
        ];
  } catch (error) {
    return [`The cron "${cron}" isn't a schedule: ${errorMessage(error)}`];
  }
};

export const offerProblems = (offer: Offer, saved: string[]) => {
  const { skill, urls } = offer;
  const text = watched(offer);
  const unsaved = urls.filter((url) => !saved.includes(url));

  return [
    ...cronProblems(offer),
    ...(text.length === 0 || text.length > MAX_WATCH_CHARS
      ? [`watch must be one sentence of at most ${MAX_WATCH_CHARS} characters`]
      : []),
    ...(skill === "monitor" &&
    (urls.length === 0 || urls.length > MAX_MONITORED_URLS)
      ? [
          `A monitor watches 1 to ${MAX_MONITORED_URLS} pages, and urls names ${urls.length}`,
        ]
      : []),
    ...(skill === "monitor"
      ? unsaved.map(
          (url) =>
            `${url} isn't the address of a saved source, so nothing shows it holds what to watch`,
        )
      : []),
  ];
};

export const offerSection = (offer: Offer, model: SupportedModel) => {
  const { skill, cron, urls } = offer;

  switch (skill) {
    case "monitor":
      return [
        OFFER_HEADING,
        "",
        `What this report rests on changes over time. To hear when it does, schedule this agent's "${MONITOR_SKILL_NAME}" skill:`,
        "",
        `- Input: \`${JSON.stringify({ urls, info: watched(offer), model })}\``,
        `- Cron: \`${cron.trim()}\``,
      ].join("\n");

    case "digest":
      return [
        OFFER_HEADING,
        "",
        `New material on this keeps coming. For a brief of what changed, schedule this agent's "${DIGEST_SKILL_NAME}" skill:`,
        "",
        `- Task: ${watched(offer)}`,
        `- Input: \`${JSON.stringify({ model })}\``,
        `- Cron: \`${cron.trim()}\``,
      ].join("\n");

    default:
      return skill satisfies never;
  }
};
