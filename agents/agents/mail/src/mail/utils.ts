import { auth, gmail, type gmail_v1 } from "@googleapis/gmail";
import addressparser from "nodemailer/lib/addressparser";
import MailComposer from "nodemailer/lib/mail-composer";
import { GRAPH_DEFAULT_RETRY_MS } from "./constants.js";
import type {
  AnsweredEmail,
  ComposedDraft,
  GraphHeader,
  GraphRecipient,
  MailDraft,
} from "./types.js";

export const createGmailClient = (accessToken: string, rootUrl?: string) => {
  const oauthClient = new auth.OAuth2();

  oauthClient.setCredentials({ access_token: accessToken });

  return gmail({
    version: "v1",
    auth: oauthClient,
    ...(rootUrl !== undefined && { rootUrl }),
  });
};

export const gmailHeader = (
  part: gmail_v1.Schema$MessagePart | undefined,
  name: string,
) =>
  part?.headers?.find(
    (candidate) => candidate.name?.toLowerCase() === name.toLowerCase(),
  )?.value ?? "";

export const isMessageId = (value: string) =>
  /^<[^<>\s]+@[^<>\s]+>$/.test(value);

export const messageIdQuery = (messageId: string) =>
  `rfc822msgid:${messageId.replace(/^<|>$/g, "")}`;

export const epochSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

export const chunksOf = <Item>(items: Item[], size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );

export const sameLabel = (first: string, second: string) =>
  first.toLowerCase() === second.toLowerCase();

export const graphHeader = (headers: GraphHeader[] | undefined, name: string) =>
  headers?.find((header) => header.name.toLowerCase() === name.toLowerCase())
    ?.value ?? "";

export const mailboxAddresses = (header: string) =>
  addressparser(header, { flatten: true }).flatMap(({ address }) =>
    address ? [address] : [],
  );

export const graphRecipients = (recipients: string[]): GraphRecipient[] =>
  addressparser(recipients.join(", "), { flatten: true }).map(
    ({ name, address }) => ({
      emailAddress: { address, ...(name && { name }) },
    }),
  );

export const replySubject = (subject: string) =>
  /^re:/i.test(subject) ? subject : `Re: ${subject}`;

export const addressedReply = (
  { to, subject }: MailDraft,
  answered: AnsweredEmail,
  ownAddresses: string[],
) => {
  const isOwn = mailboxAddresses(answered.from).some((address) =>
    ownAddresses.includes(address.toLowerCase()),
  );

  const replyTo = isOwn ? answered.to : answered.replyTo || answered.from;

  return {
    to: to.length > 0 ? to : mailboxAddresses(replyTo),
    subject: subject === "" ? replySubject(answered.subject) : subject,
  };
};

export const composeDraft = ({
  from,
  to,
  subject,
  body,
  threading,
}: ComposedDraft) =>
  new MailComposer({ from, to, subject, text: body, ...threading })
    .compile()
    .build();

export const hasStatus = (error: unknown, status: number) =>
  error instanceof Error && "status" in error && error.status === status;

export const withAngleBrackets = (messageId: string) =>
  `<${messageId.replace(/^<|>$/g, "")}>`;

export const graphFilterValue = (value: string) =>
  `'${value.replaceAll("'", "''")}'`;

export const graphAddresses = (recipients: GraphRecipient[] = []) =>
  recipients
    .map(({ emailAddress: { name, address = "" } }) =>
      name && name !== address ? `${name} <${address}>` : address,
    )
    .join(", ");

export const kqlValue = (value: string) => {
  const unquoted = value.replaceAll('"', "");

  return /\s/.test(unquoted) ? `\\"${unquoted}\\"` : unquoted;
};

export const kqlDate = (date: Date) => date.toISOString().slice(0, 10);

export const retryDelayMs = (retryAfter: string | null | undefined) => {
  const seconds = Number(retryAfter);

  return Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : GRAPH_DEFAULT_RETRY_MS;
};
