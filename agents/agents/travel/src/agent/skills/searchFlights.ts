import { MarkdownPromptRenderer } from "@4arch/strompt";
import { artifact, defineSkill } from "@agentjam/sdk";
import { z } from "zod";
import {
  CABIN_CLASSES,
  DEFAULT_OFFER_LIMIT,
  MAX_OFFER_LIMIT,
  MAX_SLICES,
  SORT_ORDERS,
} from "../../flights/constants.js";
import { FlightServices } from "../../flights/services.js";
import { SEARCH_SKILL } from "../constants.js";
import { iataCodeSchema, searchPassengersSchema } from "../types.js";

const sliceSchema = z.object({
  origin: iataCodeSchema,
  destination: iataCodeSchema,
  departureDate: z.iso.date(),
});

const searchFlightsInputSchema = z
  .object({
    slices: z
      .array(sliceSchema)
      .min(1)
      .max(MAX_SLICES)
      .describe(
        "One entry per flight leg, in travel order. A return trip has two",
      ),
    passengers: searchPassengersSchema,
    cabinClass: z.enum(CABIN_CLASSES).optional(),
    maxConnections: z
      .union([z.literal(0), z.literal(1), z.literal(2)])
      .optional(),
    sort: z.enum(SORT_ORDERS).default("price"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_OFFER_LIMIT)
      .default(DEFAULT_OFFER_LIMIT),
  })
  .refine(
    ({ slices }) =>
      slices.every(
        ({ departureDate }) =>
          departureDate >= new Date().toISOString().slice(0, 10),
      ),
    { path: ["slices"], message: "Departure dates can't be in the past" },
  )
  .refine(
    ({ slices }) => {
      const dates = slices.map(({ departureDate }) => departureDate);

      return dates.join() === dates.toSorted().join();
    },
    { path: ["slices"], message: "Departure dates must be in travel order" },
  );

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(SEARCH_SKILL, (skillSection) => {
    skillSection.subsection("Description", (subsection) => {
      subsection.text(
        `Searches airlines for flight offers, free of charge, and returns up to ${MAX_OFFER_LIMIT} ` +
          "of them, cheapest or shortest first, in offers.json. Each offer has an offerId, totalAmount, " +
          "estimatedBookingChargeCents and expiresAt, and stops being bookable at its expiresAt, often " +
          "within 30 minutes, so show the offers to your human and collect each passenger's details promptly.",
      );
    });
  });

  return renderer.render();
};

export const searchFlights = defineSkill({
  name: SEARCH_SKILL,
  description: description(),
  input: searchFlightsInputSchema,
  runsAs: ["oneOff"],
  perform: async (task) => {
    const search = task.input;

    const results = await task.step(
      "Searching airlines for offers",
      () => FlightServices.searchFlights(search),
      { done: "Searched airlines for offers" },
    );

    return artifact(JSON.stringify(results), {
      name: "offers.json",
      mimeType: "application/json",
    });
  },
});
