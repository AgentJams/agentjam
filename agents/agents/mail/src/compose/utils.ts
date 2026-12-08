import { mailboxAddresses } from "../mail/utils.js";

export const isMailbox = (recipient: string) => {
  const addresses = mailboxAddresses(recipient);

  return addresses.length === 1 && /^[^\s@]+@[^\s@]+$/.test(addresses[0]!);
};

export const oneLine = (text: string) =>
  text.replace(/\s*[\r\n]+\s*/g, " ").trim();
