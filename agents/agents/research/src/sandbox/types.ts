import { z } from "zod";

/** One line of the log `res search` keeps: a search it sent, or the mark that a search failed. */
export const searchEntrySchema = z.object({
  search: z.number().int(),
  failed: z.boolean().optional(),
});
