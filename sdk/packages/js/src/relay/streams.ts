/** One event of a server-sent event stream. */
export type StreamEvent = { event: string; data: string };

/** A comment that keeps an idle stream alive, which readers skip. */
export const pingComment = ": ping\n\n";

// Invariant: JSON.stringify escapes newlines, so each event's data fits on one `data:` line.
export const formatEvent = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const splitField = (line: string) => {
  const colon = line.indexOf(":");
  if (colon === -1) return [line, ""];

  return [line.slice(0, colon), line.slice(colon + 1).replace(/^ /, "")];
};

/** Splits the text of a server-sent event stream into its events as it arrives, skipping comments. */
export class EventParser {
  private buffer = "";
  private event = "message";
  private data: string[] = [];

  /**
   * Reads the next piece of the stream.
   *
   * @param text The piece, which may end partway through a line.
   * @returns The events the piece completed.
   */
  public push(text: string): StreamEvent[] {
    const lines = (this.buffer + text).split(/\r?\n/);
    this.buffer = lines.pop() ?? "";

    return lines.flatMap((line) => this.read(line));
  }

  private read(line: string): StreamEvent[] {
    if (line === "") return this.dispatch();
    if (line.startsWith(":")) return [];

    const [field, value = ""] = splitField(line);
    if (field === "event") this.event = value;
    if (field === "data") this.data.push(value);

    return [];
  }

  private dispatch(): StreamEvent[] {
    const event = { event: this.event, data: this.data.join("\n") };
    const dispatched = this.data.length > 0;
    this.event = "message";
    this.data = [];

    return dispatched ? [event] : [];
  }
}
