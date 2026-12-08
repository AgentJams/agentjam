/** A change the requester steered a running task with, applied once pi first reads it. */
export interface Change {
  id: string;
  text: string;
  receivedAt: Date;
  appliedAt?: Date;
}

export type ChangeListener = (changes: Change[]) => Promise<void>;
