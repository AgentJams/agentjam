import { z } from "zod";

export const earlierTestSchema = z.object({ url: z.string() });

export const earlierReviewSchema = z.object({
  repository: z.string(),
  branch: z.string().optional(),
});
