import { describe, expect, it } from "vitest";
import type { IncomingEmail } from "../src/autoDraft/types.js";
import { MAX_EVENT_DATA_BYTES } from "../src/events/constants.js";
import { emailReceivedEvent, fitBodyText } from "../src/events/utils.js";

const EMAIL: IncomingEmail = {
  messageId: "<bug-1@example.com>",
  from: "Alice <alice@example.com>",
  to: "me@example.com",
  replyTo: "alice@example.com",
  subject: "Checkout is broken",
  date: "2026-11-18T06:00:00.000Z",
  references: [],
  text: "Clicking Pay does nothing.",
  fullText: "Clicking Pay does nothing.",
};

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

describe("emailReceivedEvent", () => {
  it("carries the email's fields as its data, identified by its Message-ID", () => {
    expect(emailReceivedEvent(EMAIL, "<bug-1@example.com>")).toEqual({
      id: "<bug-1@example.com>",
      summary: "Email from Alice <alice@example.com>: Checkout is broken",
      data: {
        messageId: "<bug-1@example.com>",
        from: "Alice <alice@example.com>",
        to: "me@example.com",
        subject: "Checkout is broken",
        date: "2026-11-18T06:00:00.000Z",
        bodyText: "Clicking Pay does nothing.",
      },
    });
  });

  it("truncates a long body so the data stays within the relay's 64 KB limit", () => {
    const fullText = 'é"\n'.repeat(60_000);

    const { data } = emailReceivedEvent(
      { ...EMAIL, fullText },
      "<long@example.com>",
    );

    expect(jsonBytes(data)).toBeLessThanOrEqual(MAX_EVENT_DATA_BYTES);
    expect(jsonBytes(data)).toBeGreaterThan(MAX_EVENT_DATA_BYTES - 8);
    expect(fullText.startsWith(data.bodyText)).toBe(true);
  });

  it("caps the summary and headers however long the email's are", () => {
    const subject = "x".repeat(5_000);

    const event = emailReceivedEvent(
      { ...EMAIL, subject, fullText: "y".repeat(100_000) },
      "<long@example.com>",
    );

    expect(event.summary).toHaveLength(1_000);
    expect(event.data.subject).toHaveLength(1_000);
    expect(jsonBytes(event.data)).toBeLessThanOrEqual(MAX_EVENT_DATA_BYTES);
  });
});

describe("fitBodyText", () => {
  it("leaves values that already fit unchanged", () => {
    const value = { labels: ["bug"], bodyText: "Short" };

    expect(fitBodyText(value)).toEqual(value);
  });

  it("never splits a character outside the Basic Multilingual Plane", () => {
    const { bodyText } = fitBodyText({ bodyText: "🐛".repeat(100) }, 101);

    expect(bodyText).toBe("🐛".repeat(21));
    expect(jsonBytes({ bodyText })).toBeLessThanOrEqual(101);
  });
});
