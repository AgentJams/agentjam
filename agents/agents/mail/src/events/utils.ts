import type { IncomingEmail } from "../autoDraft/types.js";
import {
  EMAIL_RECEIVED_TRIGGER_NAME,
  MAX_EVENT_DATA_BYTES,
  MAX_EVENT_SUMMARY_CHARACTERS,
  MAX_HEADER_CHARACTERS,
} from "./constants.js";
import type { EmailReceivedEvent } from "./types.js";

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const textPrefix = (text: string, length: number) =>
  text.slice(0, length).replace(/[\uD800-\uDBFF]$/, "");

const truncateHeader = (value: string) => value.slice(0, MAX_HEADER_CHARACTERS);

export const emailReceivedEventKey = (scheduleId: string) =>
  `${EMAIL_RECEIVED_TRIGGER_NAME}:${scheduleId}`;

export const fitBodyText = <Value extends { bodyText: string }>(
  value: Value,
  maxBytes = MAX_EVENT_DATA_BYTES,
): Value => {
  // WARNING: the value's JSON with an empty `bodyText` must fit within `maxBytes`, or the result won't fit.
  const bodyText = value.bodyText.slice(0, maxBytes);

  const fits = (length: number) =>
    jsonBytes({ ...value, bodyText: textPrefix(bodyText, length) }) <= maxBytes;

  let longest = 0;
  let tooLong = bodyText.length + 1;

  while (tooLong - longest > 1) {
    const middle = Math.floor((longest + tooLong) / 2);

    if (fits(middle)) {
      longest = middle;
    } else {
      tooLong = middle;
    }
  }

  return { ...value, bodyText: textPrefix(bodyText, longest) };
};

export const emailReceivedEvent = (
  email: IncomingEmail,
  messageId: string,
): EmailReceivedEvent => {
  const id = truncateHeader(messageId);

  return {
    id,
    summary: `Email from ${email.from}: ${email.subject}`.slice(
      0,
      MAX_EVENT_SUMMARY_CHARACTERS,
    ),
    data: fitBodyText({
      messageId: id,
      from: truncateHeader(email.from),
      to: truncateHeader(email.to),
      subject: truncateHeader(email.subject),
      date: email.date,
      bodyText: email.fullText,
    }),
  };
};
