import { z } from "zod";

export const surfaceChangesSchema = z.object({
  origin: z.string(),
  baseline: z.boolean(),
  changes: z.array(
    z.object({
      area: z.string(),
      change: z.enum(["added", "removed", "changed"]),
      item: z.string(),
      was: z.string().optional(),
    }),
  ),
});

export type SurfaceChanges = z.infer<typeof surfaceChangesSchema>;

/** What a monitoring schedule's last run recorded. */
export interface SurfaceSnapshotRecord {
  scheduleId: string;
  /** Whoever the schedule runs for. */
  principal: string;
  /** The website the schedule was authorized to watch. */
  origin: string;
  snapshot: string;
}
