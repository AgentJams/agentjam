import { describe, expect, it } from "vitest";
import { EventParser, formatEvent, pingComment } from "../src/relay/streams.js";

describe("EventParser", () => {
  it("reads the events a stream formats, skipping its pings", () => {
    const parser = new EventParser();

    const events = parser.push(
      `${formatEvent("connected", { session: "s" })}${pingComment}${formatEvent("deliver", { id: "1" })}`,
    );

    expect(events).toEqual([
      { event: "connected", data: '{"session":"s"}' },
      { event: "deliver", data: '{"id":"1"}' },
    ]);
  });

  it("keeps a partial event until the rest of it arrives", () => {
    const parser = new EventParser();
    const wire = formatEvent("deliver", { text: "line one\nline two" });
    const split = wire.indexOf("data:") + 7;

    expect(parser.push(wire.slice(0, split))).toEqual([]);
    expect(parser.push(wire.slice(split))).toEqual([
      { event: "deliver", data: '{"text":"line one\\nline two"}' },
    ]);
  });

  it("joins multi-line data, reads CRLF line endings, and names unnamed events messages", () => {
    const parser = new EventParser();

    expect(
      parser.push("data: first\r\ndata:second\r\nretry\r\n\r\n\n"),
    ).toEqual([{ event: "message", data: "first\nsecond" }]);
  });
});
