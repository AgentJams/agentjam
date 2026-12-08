import { z } from "zod";
import type { ProspectingContext } from "../prospecting/types.js";

const listedPersonSchema = z.object({
  name: z.string(),
  linkedinUrl: z.string(),
  title: z.string().optional(),
  company: z.string().optional(),
  location: z.string().optional(),
  headline: z.string().optional(),
});

const positionSchema = z.object({
  title: z.string().nullable(),
  company: z.string().nullable(),
});

const updatedPersonSchema = z.object({
  name: z.string(),
  linkedinUrl: z.string(),
  was: positionSchema,
  now: positionSchema,
});

export const refreshReportSchema = z.object({
  checkedAt: z.string(),
  query: z.string(),
  people: z.array(listedPersonSchema),
  changed: z.boolean(),
  added: z.array(listedPersonSchema),
  removed: z.array(listedPersonSchema),
  updated: z.array(updatedPersonSchema),
  previousCheckedAt: z.string().nullable(),
});

export type ListedPerson = z.infer<typeof listedPersonSchema>;

export type UpdatedPerson = z.infer<typeof updatedPersonSchema>;

export type RefreshReport = z.infer<typeof refreshReportSchema>;

export type ListChanges = Pick<RefreshReport, "added" | "removed" | "updated">;

export interface RefreshRequest {
  query: string;
  limit: number;
}

export type RefreshContext = Pick<ProspectingContext, "task">;
