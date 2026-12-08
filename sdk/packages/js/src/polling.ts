import { AgentJamError } from "./errors.js";
import type { JsonObject, JsonSchema, TriggerSchedule } from "./types.js";
import type { WatermarkStore } from "./watermarks.js";

/** @internal What `pollSchedule()` needs to poll for one schedule's events. */
export type PollOptions<Value extends JsonObject> = {
  schedule: TriggerSchedule;
  watermarks: WatermarkStore;
  /** The watermark of a schedule polled for the first time. */
  initial: Value;
  intervalMinutes: number;
  /** What the poll looks for, such as `acme/shop for opened pull requests`, which failed polls report. */
  target: string;
  onError: (error: unknown) => void;
  poll: (watermark: Watermark<Value>) => Promise<void>;
};

const maxSummaryLength = 1000;

const minuteMs = 60_000;

/** @internal A schedule's polling progress, which stops being saved once its polling stops. */
export class Watermark<Value extends JsonObject> {
  constructor(
    private value: Value,
    private readonly save: (value: Value) => Promise<void>,
    private readonly signal: AbortSignal,
  ) {}

  public get current(): Value {
    return this.value;
  }

  /**
   * Merges `changes` into the watermark and saves it, unless polling stopped, since a stopped schedule's
   * `fire` does nothing and the session that took it over must still fire what this one saw.
   */
  public async advance(changes: Partial<Value>) {
    if (this.signal.aborted) return;

    this.value = { ...this.value, ...changes };
    await this.save(this.value);
  }
}

/** @internal Describes a config's `pollIntervalMinutes` property. */
export const constructIntervalProperty = (target: string): JsonSchema => ({
  type: "integer",
  minimum: 1,
  maximum: 60,
  description: `How often to check for ${target}, in minutes`,
});

/** @internal Cuts a summary down to the characters an event's summary holds. */
export const truncateSummary = (summary: string) =>
  summary.slice(0, maxSummaryLength);

const describeError = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * @internal Polls for a schedule's events now and `intervalMinutes` after each poll ends, from the watermark
 * `watermarks` holds for the schedule, or `initial` the first time, which it saves right away.
 */
export const pollSchedule = async <Value extends JsonObject>({
  schedule,
  watermarks,
  initial,
  intervalMinutes,
  target,
  onError,
  poll,
}: PollOptions<Value>) => {
  const key = `${schedule.from}/${schedule.id}`;
  const stored = await watermarks.get(key);
  if (!stored) await watermarks.set(key, initial);

  const controller = new AbortController();
  const watermark = new Watermark(
    { ...initial, ...stored },
    (value) => watermarks.set(key, value),
    controller.signal,
  );

  let timer: NodeJS.Timeout | undefined;

  const pollRepeatedly = async () => {
    await poll(watermark).catch((error: unknown) =>
      onError(
        new AgentJamError(`Couldn't check ${target}: ${describeError(error)}`, {
          cause: error,
        }),
      ),
    );

    if (controller.signal.aborted) return;

    timer = setTimeout(() => void pollRepeatedly(), intervalMinutes * minuteMs);
  };

  void pollRepeatedly();

  return {
    stop: () => {
      controller.abort();
      clearTimeout(timer);
    },
  };
};
