import { MarkdownPromptRenderer } from "@4arch/strompt";
import {
  accept,
  artifact,
  defineSkill,
  type IncomingTask,
} from "@agentjam/sdk";
import { z } from "zod";
import {
  BOOKING_MARKUP_BPS,
  BOOKING_MIN_AUTHORIZED_CENTS,
  GENDERS,
  MAX_PASSENGERS,
  TITLES,
} from "../../flights/constants.js";
import { FlightServices } from "../../flights/services.js";
import type { BookingReceipt } from "../../flights/types.js";
import { bookingCostCents, toCents } from "../../flights/utils.js";
import { BOOK_SKILL, SEARCH_SKILL } from "../constants.js";
import { amountSchema } from "../types.js";

const identityDocumentSchema = z.object({
  type: z.literal("passport"),
  uniqueIdentifier: z.string().trim().min(1),
  issuingCountryCode: z
    .string()
    .regex(/^[A-Z]{2}$/, "Must be an ISO 3166-1 alpha-2 country code"),
  expiresOn: z.iso.date(),
});

const travellerSchema = z.object({
  title: z.enum(TITLES),
  givenName: z.string().trim().min(1),
  familyName: z.string().trim().min(1),
  gender: z.enum(GENDERS),
  bornOn: z.iso.date(),
  email: z.email().describe("The passenger's own email address"),
  phoneNumber: z
    .string()
    .regex(
      /^\+[1-9]\d{6,14}$/,
      "Must be an E.164 phone number, like +14155550123",
    )
    .describe(
      "The passenger's phone number in E.164 format, such as +14155550123",
    ),
  identityDocument: identityDocumentSchema
    .optional()
    .describe(
      "The passenger's passport, required when the offer has passengerIdentityDocumentsRequired",
    ),
  infantIndex: z
    .number()
    .int()
    .min(0)
    .max(MAX_PASSENGERS - 1)
    .optional()
    .describe(
      "For an adult travelling with an infant, the infant's index in passengers. Each infant needs an adult with its index",
    ),
});

const bookFlightInputSchema = z.object({
  offerId: z
    .string()
    .trim()
    .min(1)
    .describe(`The id of the offer to book, from "${SEARCH_SKILL}"`),
  expectedTotalAmount: amountSchema.describe(
    "The offer's totalAmount from the search. The booking is refused if the price has risen above it",
  ),
  passengers: z
    .array(travellerSchema)
    .min(1)
    .max(MAX_PASSENGERS)
    .describe("One entry per searched passenger, in the same order"),
});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(BOOK_SKILL, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          `Books an offer from "${SEARCH_SKILL}" before its expiresAt and returns the airline's booking ` +
            "reference in booking.json. Propose it with maxPriceCents of at least the offer's estimatedBookingChargeCents.",
        );
      })
      .subsection("After Booking", (subsection) => {
        subsection.text(
          "Show your human the booking reference and the airline's conditions of carriage from " +
            "conditionsOfCarriageUrls. The passengers check in with the airline themselves.",
        );
      });
  });

  return renderer.render();
};

export const bookFlight = defineSkill({
  name: BOOK_SKILL,
  description: description(),
  input: bookFlightInputSchema,
  runsAs: ["oneOff"],
  irreversible: true,
  price: {
    model: "cost_plus",
    markupBps: BOOKING_MARKUP_BPS,
    minAuthorizedCents: BOOKING_MIN_AUTHORIZED_CENTS,
    currency: "usd",
  },
  consider: async (proposal) => {
    await FlightServices.assertBookable(proposal.input);

    return accept();
  },
  perform: async (task) => {
    const request = task.input;

    const offer = await task.step(
      "Confirming the latest price with the airline",
      () => FlightServices.assertBookable(request),
      { done: "Confirmed the latest price with the airline" },
    );

    const receipt = await task.step(
      `Booking with ${offer.owner.name}`,
      async () => {
        task.signal.throwIfAborted();

        await task.commit({
          costCents: bookingCostCents(toCents(offer.total_amount)),
        });

        return FlightServices.bookOffer(offer, request, {
          agentjam_task_id: task.id,
          agentjam_requester: task.from,
        });
      },
      { done: `Booked with ${offer.owner.name}` },
    );

    await task
      .deliver(
        artifact(JSON.stringify(receipt), {
          name: "booking.json",
          mimeType: "application/json",
        }),
      )
      .catch((error: unknown) => {
        reportUnchargedOrder(task, receipt);
        throw error;
      });

    if (task.signal.aborted) reportUnchargedOrder(task, receipt);
  },
});

const reportUnchargedOrder = (task: IncomingTask, receipt: BookingReceipt) => {
  console.error(
    `Order ${receipt.orderId} (${receipt.bookingReference}) was booked for task ${task.id} from ` +
      `${task.from}, which ended before it could be charged`,
  );
};
