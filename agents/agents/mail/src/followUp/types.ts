/** A thread whose latest email the mailbox's owner sent, so nobody has answered it yet. */
export interface UnansweredThread {
  threadId: string;
  subject: string;
  /** Who the owner's email was sent to. */
  to: string;
  sentAt: string;
  /** How many whole days ago the owner's email was sent. */
  waitingDays: number;
  /** How many emails the thread holds, the owner's among them. */
  emails: number;
}

/** The threads among a search's matches that are still waiting for an answer. */
export interface UnansweredReport {
  matched: number;
  /** How many threads the matches belong to and were checked. */
  threads: number;
  capped: boolean;
  unansweredCount: number;
  /** The unanswered threads, longest waiting first, as many as a report holds. */
  unanswered: UnansweredThread[];
}
