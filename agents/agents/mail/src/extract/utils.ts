import { createHash } from "node:crypto";
import { DAY_MS } from "../mail/constants.js";
import {
  CALENDAR_DATE,
  CALENDAR_DATE_TIME,
  CSV_FORMULA_START,
  ICS_LINE_OCTETS,
  ICS_PRODUCT_ID,
  ICS_UID_DOMAIN,
  INVOICE_COLUMNS,
} from "./constants.js";
import type {
  CalendarEvent,
  CurrencyTotal,
  EventRow,
  Invoice,
  InvoiceRow,
} from "./types.js";

const isInstant = (text: string) => !Number.isNaN(Date.parse(text));

const isCalendarDate = (text: string) =>
  CALENDAR_DATE.test(text) &&
  isInstant(`${text}T00:00:00Z`) &&
  // INVARIANT: a date that doesn't exist, such as 2026-02-30, parses to another day, so it's compared with
  // what it parses to.
  new Date(`${text}T00:00:00Z`).toISOString().startsWith(text);

const isCalendarDateTime = (text: string) =>
  CALENDAR_DATE_TIME.test(text) &&
  isCalendarDate(text.slice(0, 10)) &&
  isInstant(`${text}:00Z`);

const isTimeZone = (timeZone: string) => {
  try {
    return Boolean(new Intl.DateTimeFormat("en-US", { timeZone }));
  } catch {
    return false;
  }
};

export const invoiceProblems = ({
  vendor,
  invoiceDate,
  dueDate,
  currency,
}: Invoice) => [
  ...(vendor.trim() === "" ? ["Name the vendor of every invoice"] : []),
  ...[invoiceDate, dueDate]
    .filter((date) => date !== null && !isCalendarDate(date))
    .map((date) => `Write the date "${date}" as YYYY-MM-DD, or leave it null`),
  ...(currency !== null && !/^[A-Z]{3}$/.test(currency)
    ? [
        `Write the currency "${currency}" as its three-letter ISO 4217 code, or leave it null`,
      ]
    : []),
];

export const eventProblems = ({
  title,
  start,
  end,
  timeZone,
}: CalendarEvent) => {
  const isAllDay = isCalendarDate(start);
  const isSameKind = isAllDay ? isCalendarDate : isCalendarDateTime;

  return [
    ...(title.trim() === "" ? ["Give every event a title"] : []),
    ...(isAllDay || isCalendarDateTime(start)
      ? []
      : [`Write the start "${start}" as YYYY-MM-DD or YYYY-MM-DDTHH:MM`]),
    ...(end !== null && !isSameKind(end)
      ? [
          `Write the end "${end}" the same way as the start "${start}", or leave it null`,
        ]
      : []),
    ...(end !== null && isSameKind(end) && end < start
      ? [`The end "${end}" is before the start "${start}"`]
      : []),
    ...(timeZone !== null && !isTimeZone(timeZone)
      ? [
          `Write the time zone "${timeZone}" as an IANA zone such as Europe/Berlin, or leave it null`,
        ]
      : []),
  ];
};

const csvCell = (value: string | number | null) => {
  if (typeof value !== "string") {
    return value === null ? "" : String(value);
  }

  const text = CSV_FORMULA_START.test(value) ? `'${value}` : value;

  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export const invoicesCsv = (rows: InvoiceRow[]) =>
  [
    [...INVOICE_COLUMNS],
    ...rows.map(({ email, invoice }) => [
      invoice.invoiceDate,
      invoice.vendor,
      invoice.invoiceNumber,
      invoice.dueDate,
      invoice.currency,
      invoice.total,
      invoice.tax,
      invoice.status,
      email.from,
      email.subject,
      email.date,
      email.threadId,
    ]),
  ]
    .map((cells) => `${cells.map(csvCell).join(",")}\r\n`)
    .join("");

export const invoiceTotals = (rows: InvoiceRow[]): CurrencyTotal[] =>
  [
    ...Map.groupBy(
      rows.filter(({ invoice }) => invoice.total !== null),
      ({ invoice }) => invoice.currency ?? "unknown",
    ),
  ].map(([currency, group]) => ({
    currency,
    total:
      Math.round(
        group.reduce((sum, { invoice }) => sum + (invoice.total ?? 0), 0) * 100,
      ) / 100,
    invoices: group.length,
  }));

const zoneOffsetMs = (instant: Date, timeZone: string) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(instant);

  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((candidate) => candidate.type === type)!.value);

  const wallClock = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );

  return wallClock - instant.getTime();
};

export const zonedInstant = (local: string, timeZone: string) => {
  const wallClock = Date.parse(`${local}:00Z`);

  // WARNING: a zone's offset depends on the instant, which is what is being found, so the offset is read at
  // a first guess and read again at the instant that guess gives, which settles it across a clock change.
  const guess = wallClock - zoneOffsetMs(new Date(wallClock), timeZone);

  return new Date(wallClock - zoneOffsetMs(new Date(guess), timeZone));
};

const compact = (text: string) => text.replace(/[-:]/g, "");

const utcStamp = (instant: Date) =>
  `${compact(instant.toISOString().slice(0, 19))}Z`;

const dayAfter = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

const icsText = (text: string) =>
  text
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");

const folded = (line: string) => {
  const pieces = [""];

  for (const character of line) {
    const piece = pieces.at(-1)!;
    const room = ICS_LINE_OCTETS - (pieces.length > 1 ? 1 : 0);

    if (Buffer.byteLength(piece + character) > room) {
      pieces.push(character);
    } else {
      pieces[pieces.length - 1] = piece + character;
    }
  }

  return pieces.join("\r\n ");
};

const eventTimes = ({ start, end, timeZone }: CalendarEvent) => {
  if (CALENDAR_DATE.test(start)) {
    return [
      `DTSTART;VALUE=DATE:${compact(start)}`,
      `DTEND;VALUE=DATE:${compact(dayAfter(end ?? start))}`,
    ];
  }

  const stamp = (local: string) =>
    // INVARIANT: a time with no zone is written as a floating time, which a calendar shows at that time on
    // the clock wherever it's opened, rather than guessing a zone.
    timeZone === null
      ? `${compact(local)}00`
      : utcStamp(zonedInstant(local, timeZone));

  return [
    `DTSTART:${stamp(start)}`,
    ...(end === null ? [] : [`DTEND:${stamp(end)}`]),
  ];
};

const eventLines = ({ email, event, index }: EventRow, stampedAt: Date) => {
  const uid = createHash("sha256")
    .update(`${email.id}/${index}`)
    .digest("hex")
    .slice(0, 32);

  const description = [
    ...(event.notes === null ? [] : [event.notes, ""]),
    `From: ${email.from}`,
    `Email: ${email.subject}`,
  ].join("\n");

  return [
    "BEGIN:VEVENT",
    `UID:${uid}@${ICS_UID_DOMAIN}`,
    `DTSTAMP:${utcStamp(stampedAt)}`,
    ...eventTimes(event),
    `SUMMARY:${icsText(event.title)}`,
    ...(event.location === null ? [] : [`LOCATION:${icsText(event.location)}`]),
    `DESCRIPTION:${icsText(description)}`,
    "END:VEVENT",
  ];
};

export const eventsIcs = (rows: EventRow[], stampedAt: Date) =>
  // INVARIANT: every event passed `eventProblems`.
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${ICS_PRODUCT_ID}`,
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    ...rows.flatMap((row) => eventLines(row, stampedAt)),
    "END:VCALENDAR",
  ]
    .map((line) => `${folded(line)}\r\n`)
    .join("");
