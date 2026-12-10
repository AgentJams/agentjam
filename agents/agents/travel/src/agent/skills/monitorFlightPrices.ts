import { MarkdownPromptRenderer } from "@4arch/strompt";
import {
  accept,
  artifact,
  defineSkill,
  isIntervalAtLeast,
  reject,
} from "@agentjam/sdk";
import { z } from "zod";
import {
  BILLING_CURRENCY,
  CABIN_CLASSES,
  DEFAULT_MONITOR_OFFER_LIMIT,
  MAX_OFFER_LIMIT,
} from "../../flights/constants.js";
import { FlightServices } from "../../flights/services.js";
import {
  BOOK_SKILL,
  MIN_MONITOR_INTERVAL_HOURS,
  MONITOR_SKILL,
  SEARCH_SKILL,
} from "../constants.js";
import {
  amountSchema,
  iataCodeSchema,
  searchPassengersSchema,
} from "../types.js";

// WARNING: every run of a schedule parses its input again, so a refinement against today's date would fail the runs left once the departure date passes. assertMonitorable checks the dates once, at proposal time.
const monitorFlightPricesInputSchema = z
  .object({
    origin: iataCodeSchema,
    destination: iataCodeSchema,
    departureDate: z.iso
      .date()
      .describe("The departure date, which must be after today"),
    returnDate: z.iso
      .date()
      .optional()
      .describe("The return date, which makes it a return trip"),
    passengers: searchPassengersSchema,
    cabinClass: z.enum(CABIN_CLASSES).optional(),
    maxConnections: z
      .union([z.literal(0), z.literal(1), z.literal(2)])
      .optional(),
    targetTotalAmount: amountSchema
      .optional()
      .describe(
        `An amount like "350.00" in ${BILLING_CURRENCY}. Each run then reports whether the cheapest offer ` +
          "is at or below it as targetReached",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_OFFER_LIMIT)
      .default(DEFAULT_MONITOR_OFFER_LIMIT),
  })
  .refine(({ origin, destination }) => origin !== destination, {
    path: ["destination"],
    message: "The destination must differ from the origin",
  })
  .refine(
    ({ departureDate, returnDate }) =>
      returnDate === undefined || returnDate >= departureDate,
    {
      path: ["returnDate"],
      message: "The return date can't be before the departure date",
    },
  );

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(MONITOR_SKILL, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Checks the fares of a flight between two airports on a schedule, free of charge. Each run " +
            `searches airlines again and returns the cheapest offers, ${DEFAULT_MONITOR_OFFER_LIMIT} by default.`,
        );
      })
      .subsection("Scheduling", (subsection) => {
        subsection.unorderedList(
          "Propose it as a schedule, never as a one-off task",
          (rules) => {
            rules
              .bullet(
                'Set a "cron" that runs at most once a day, such as {"expression":"0 9 * * *"} ' +
                  "for every day at 09:00 UTC",
              )
              .bullet(
                'Set an "expiresAt" no later than midnight UTC at the start of the departureDate, ' +
                  "so the schedule ends before the flight departs",
              );
          },
        );
      })
      .subsection("Results", (subsection) => {
        subsection.text(
          "Each run delivers price-check.json with checkedAt, lowestTotalAmount, currency, targetReached " +
            `and offers in the same format as "${SEARCH_SKILL}", which can be booked with "${BOOK_SKILL}" ` +
            "before they expire. The agent keeps no price history, so " +
            "compare runs to see how the fare moved.",
        );
      });
  });

  return renderer.render();
};

export const monitorFlightPrices = defineSkill({
  name: MONITOR_SKILL,
  description: description(),
  input: monitorFlightPricesInputSchema,
  runsAs: ["cron"],
  consider: ({ input, cron, expiresAt }) => {
    // INVARIANT: the SDK refuses every proposal of a skill that only runs on a cron before it reaches `consider`.
    if (!isIntervalAtLeast(cron!, MIN_MONITOR_INTERVAL_HOURS * 3_600_000)) {
      return reject(
        `"${MONITOR_SKILL}" runs at most once a day, but "${cron!.expression}" runs more often. ` +
          'Use a cron such as "0 9 * * *"',
      );
    }

    FlightServices.assertMonitorable(input, expiresAt);

    return accept();
  },
  perform: async (task) => {
    const monitor = task.input;

    const route = `${monitor.origin} to ${monitor.destination}`;

    const priceCheck = await task.step(
      `Checking fares from ${route}`,
      () => FlightServices.checkPrices(monitor),
      { done: `Checked fares from ${route}` },
    );

    return artifact(JSON.stringify(priceCheck), {
      name: "price-check.json",
      mimeType: "application/json",
    });
  },
});
