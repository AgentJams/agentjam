/** An email a mailing list asks to be sent, to leave it. */
export interface UnsubscribeEmail {
  address: string;
  subject: string;
}

/** The ways a mailing list's email says it can be left, from its List-Unsubscribe headers. */
export interface UnsubscribeOptions {
  /** The web pages that unsubscribe, which the agent reports and never opens. */
  links: string[];
  emails: UnsubscribeEmail[];
  /** Whether the first link unsubscribes in one click once the owner opens it, per RFC 8058. */
  oneClick: boolean;
}

/** One sender of mailing list email, with how much of it a search matched and how to leave the list. */
export interface Subscription {
  sender: string;
  /** The sender's name and address, as its newest email gives them. */
  from: string;
  count: number;
  unread: number;
  newest: string;
  oldest: string;
  unsubscribe: UnsubscribeOptions;
}

/** The mailing lists among a search's matches. */
export interface SubscriptionReport {
  matched: number;
  capped: boolean;
  /** How many of the matches a mailing list sent, which is the ones with a List-Unsubscribe header. */
  fromLists: number;
  senderCount: number;
  /** The senders with the most email, as many as a report holds. */
  senders: Subscription[];
}
