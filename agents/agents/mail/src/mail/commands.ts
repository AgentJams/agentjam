import type { Mailbox, MailboxSource } from "../autoDraft/types.js";
import { GmailAdapter } from "./adapters/gmail.js";
import { GmailMailboxSource } from "./adapters/gmailMailboxSource.js";
import { OutlookAdapter } from "./adapters/outlook.js";
import { OutlookMailboxSource } from "./adapters/outlookMailboxSource.js";
import type { MailAdapter, MailProvider } from "./types.js";

export const createMailAdapter = (
  provider: MailProvider,
  accessToken: string,
): MailAdapter => {
  switch (provider) {
    case "gmail":
      return new GmailAdapter(accessToken);

    case "outlook":
      return new OutlookAdapter(accessToken);

    default: {
      const unsupportedProvider: never = provider;

      throw new Error(
        `Unsupported mail provider: ${String(unsupportedProvider)}`,
      );
    }
  }
};

export const createMailboxSource = (
  { provider, emailAddress }: Mailbox,
  accessToken: string,
): MailboxSource => {
  switch (provider) {
    case "gmail":
      return new GmailMailboxSource(accessToken, emailAddress);

    case "outlook":
      return new OutlookMailboxSource(accessToken);

    default: {
      const unsupportedProvider: never = provider;

      throw new Error(
        `Unsupported mail provider: ${String(unsupportedProvider)}`,
      );
    }
  }
};
