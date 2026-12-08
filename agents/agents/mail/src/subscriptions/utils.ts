import { senderAddress } from "../bulk/utils.js";
import type { MailMessageState } from "../mail/types.js";
import {
  DEFAULT_UNSUBSCRIBE_SUBJECT,
  MAX_UNSUBSCRIBE_LINKS,
  ONE_CLICK_POST,
} from "./constants.js";
import type {
  Subscription,
  UnsubscribeEmail,
  UnsubscribeOptions,
} from "./types.js";

const toUnsubscribeEmail = (target: string): UnsubscribeEmail | undefined => {
  const [address = "", query = ""] = target.slice("mailto:".length).split("?");
  const subject = new URLSearchParams(query).get("subject");

  return /^[^\s@]+@[^\s@]+$/.test(address)
    ? { address, subject: subject || DEFAULT_UNSUBSCRIBE_SUBJECT }
    : undefined;
};

export const unsubscribeOptions = (
  unsubscribe: string,
  unsubscribePost: string,
): UnsubscribeOptions => {
  const targets = [...unsubscribe.matchAll(/<([^<>]+)>/g)].map(([, target]) =>
    target!.trim(),
  );

  const links = targets
    .filter((target) => /^https:\/\//i.test(target))
    .slice(0, MAX_UNSUBSCRIBE_LINKS);

  return {
    links,
    emails: targets
      .filter((target) => /^mailto:/i.test(target))
      .flatMap((target) => toUnsubscribeEmail(target) ?? []),
    oneClick:
      links.length > 0 &&
      unsubscribePost.replaceAll(" ", "").toLowerCase() === ONE_CLICK_POST,
  };
};

export const subscriptionsOf = (states: MailMessageState[]): Subscription[] =>
  [
    ...Map.groupBy(
      states.filter(({ unsubscribe }) => unsubscribe !== ""),
      ({ from }) => senderAddress(from),
    ),
  ]
    .map(([sender, emails]) => {
      const byDate = emails.toSorted((first, second) =>
        first.date.localeCompare(second.date),
      );

      const newest = byDate.at(-1)!;

      return {
        sender,
        from: newest.from,
        count: emails.length,
        unread: emails.filter(({ read }) => !read).length,
        newest: newest.date,
        oldest: byDate[0]!.date,
        unsubscribe: unsubscribeOptions(
          newest.unsubscribe,
          newest.unsubscribePost,
        ),
      };
    })
    .toSorted((first, second) => second.count - first.count);
