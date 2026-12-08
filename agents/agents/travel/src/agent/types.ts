import { z } from "zod";
import { ADULT_AGE, MAX_PASSENGERS } from "../flights/constants.js";

export const iataCodeSchema = z
  .string()
  .regex(/^[A-Z]{3}$/, "Must be a 3-letter uppercase IATA airport or city code")
  .describe("A 3-letter IATA airport or city code");

const searchPassengerSchema = z.union([
  z.object({ type: z.literal("adult") }),
  z.object({
    age: z
      .number()
      .int()
      .min(0)
      .max(ADULT_AGE - 1),
  }),
]);

export const searchPassengersSchema = z
  .array(searchPassengerSchema)
  .min(1)
  .max(MAX_PASSENGERS)
  .refine((passengers) => passengers.some((passenger) => "type" in passenger), {
    message: "At least one adult must travel",
  })
  .describe(
    '{"type":"adult"} for each adult, and {"age":N} for each passenger under 18. At least one adult must travel',
  );

export const amountSchema = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, 'Must be an amount like "123.45"');
