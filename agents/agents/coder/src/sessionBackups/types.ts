import { z } from "zod";
import type { PiSession } from "../pi/types.js";

export const sessionBackupSchema = z.object({
  name: z.string().regex(/^[^/]+\.jsonl$/),
  text: z.string(),
});

export type SessionBackup = z.infer<typeof sessionBackupSchema>;

export const tracedInputSchema = z.object({ repository: z.string() });

export interface SessionSource {
  session: PiSession | undefined;
  continues: string | undefined;
  repository: string;
}
