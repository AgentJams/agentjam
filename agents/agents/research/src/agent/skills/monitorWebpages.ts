import { MarkdownPromptRenderer } from "@4arch/strompt";
import { modelChoiceSchema } from "@agentjam/lib-models";
import {
  accept,
  isIntervalAtLeast,
  reject,
  type TaskOutput,
} from "@agentjam/sdk";
import { z } from "zod";
import {
  MAX_INFO_LENGTH,
  MAX_MONITORED_URLS,
  MIN_MONITOR_INTERVAL_MINUTES,
} from "../../monitors/constants.js";
import { MonitorServices } from "../../monitors/services.js";
import {
  MARKUP_BPS,
  MONITOR_MIN_AUTHORIZED_CENTS,
  MONITOR_SKILL_NAME,
} from "../constants.js";
import { defineSkill } from "../types.js";

export const monitorInputSchema = z.object({
  urls: z
    .array(z.url())
    .min(1)
    .max(MAX_MONITORED_URLS)
    .transform((urls) => [...new Set(urls)])
    .describe("The webpages to check on every run"),
  info: z
    .string()
    .trim()
    .min(1)
    .max(MAX_INFO_LENGTH)
    .describe(
      "What each report should consist of, such as the price and stock of the Sony WH-1000XM5 on each page",
    ),
  ...modelChoiceSchema().shape,
});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(MONITOR_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          `Checks up to ${MAX_MONITORED_URLS} webpages and writes a report on them, made of whatever ` +
            "the requester asks for, such as a product's price across stores, a live score or a " +
            "status page's incidents. Schedule it with a cron to check the pages on a timetable and " +
            "learn what changed since the last run. Each run is compared with the values of the schedule's " +
            "last runs, so a report can cover trends, such as a price that fell two runs in a row. The task's " +
            "text is passed along as a note, such as which variant to look for.",
        );
      })
      .subsection("Scheduling", (subsection) => {
        subsection.text(
          'Pass a cron, such as {"expression":"*/15 * * * *"} to check every 15 minutes. Runs must be ' +
            `at least ${MIN_MONITOR_INTERVAL_MINUTES} minutes apart, and a run that's due while the ` +
            "previous one is still working is skipped.",
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          'Each run returns monitor-report.json: {"checkedAt","urls","report","changed","changes",' +
            '"previousCheckedAt"}, where report is Markdown and changes says what differs from the ' +
            "previous run's report. A scheduled run also returns extract.py, the script that reads the pages, and " +
            "monitor-state.json, which the next run goes on from. A one-off task returns the same report without " +
            "comparing or storing it.",
        );
      });
  });

  return renderer.render();
};

export const monitorWebpages = defineSkill({
  name: MONITOR_SKILL_NAME,
  description: description(),
  input: monitorInputSchema,
  price: {
    model: "cost_plus",
    currency: "usd",
    markupBps: MARKUP_BPS,
    minAuthorizedCents: MONITOR_MIN_AUTHORIZED_CENTS,
  },
  consider: ({ cron }) => {
    if (
      cron !== undefined &&
      !isIntervalAtLeast(cron, MIN_MONITOR_INTERVAL_MINUTES * 60_000)
    ) {
      return reject(
        `"${MONITOR_SKILL_NAME}" runs at most every ${MIN_MONITOR_INTERVAL_MINUTES} minutes, but "${cron.expression}" ` +
          `runs more often. Use a cron such as "*/${MIN_MONITOR_INTERVAL_MINUTES} * * * *".`,
      );
    }

    return accept();
  },
  perform: (task, { modelFor }): Promise<TaskOutput> => {
    const { input } = task;

    return MonitorServices.monitor(modelFor(input.model), task, input);
  },
});
