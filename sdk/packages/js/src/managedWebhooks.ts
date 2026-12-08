import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import { AgentJamError } from "./errors.js";
import type { EventSource } from "./events.js";
import { readSourceRequest } from "./events.js";
import { constructEventSchema } from "./inputs.js";
import type { Watermark } from "./polling.js";
import { pollSchedule } from "./polling.js";
import type {
  ConnectionFetch,
  JsonObject,
  JsonSchema,
  JsonTrigger,
  TriggerContext,
  TriggerEvent,
  TriggerSchedule,
} from "./types.js";
import type { WatermarkStore } from "./watermarks.js";
import { MemoryWatermarkStore } from "./watermarks.js";

/** Options for the triggers of a provider whose schedules each get their own webhook, such as `datadogTriggers()`. */
export type ManagedWebhooksOptions = {
  /** The public URL where your server passes the provider's webhooks to `agent.receiveEvents()`. */
  url: string;
  /** A secret only your agent knows, which each schedule's webhook secret derives from. Pass the same to its webhooks source. */
  secret: string;
  /** Where the fallback polls keep each schedule's progress. Defaults to a `MemoryWatermarkStore`, which forgets it on exit. */
  watermarks?: WatermarkStore;
  /** How often the fallback polls look for events a webhook missed, in minutes. Defaults to 5. */
  pollIntervalMinutes?: number;
  /** Handles a failed fallback poll, which is tried again at the next interval. Defaults to `console.error`. */
  onError?: (error: unknown) => void;
};

/** @internal A schedule's own webhook at a provider, the same each time its trigger activates. */
export type ScheduleWebhook = {
  /** Names what the trigger creates at the provider, such as `agentjam-1f2e3d4c5b6a7980`. */
  name: string;
  url: string;
  /** The schedule's own secret, which the provider sends or signs each request with. */
  secret: string;
};

type WebhookStep = (
  webhook: ScheduleWebhook,
  schedule: TriggerSchedule,
  context: TriggerContext,
) => Promise<void>;

/** @internal What a managed webhook trigger does at its provider for each schedule. */
export type WebhookSubscriber = {
  provider: string;
  description: string;
  config: JsonSchema;
  /** Creates or updates the schedule's webhook at the provider. It must be safe to repeat. */
  subscribe: WebhookStep;
  /** Removes what `subscribe` created, leaving the rest of the provider's settings as they were. */
  unsubscribe: WebhookStep;
  /** Lists the events since `since` that a lost webhook would miss, with the same ids their webhooks carry. */
  reconcile?: (
    since: Date,
    schedule: TriggerSchedule,
    context: TriggerContext,
  ) => Promise<TriggerEvent[]>;
};

type ReconcileWatermark = { since: string; checkedAt: string };

const namePrefix = "agentjam-";

const overlapMs = 2 * 60_000;

/** @internal The header that names the schedule webhook a request was sent to. */
export const subscriptionHeader = "x-agentjam-subscription";

/** @internal The header that carries a schedule webhook's secret. */
export const secretHeader = "x-agentjam-secret";

const computeSha256 = (text: string) =>
  createHash("sha256").update(text).digest();

/** @internal Derives the secret of the schedule webhook named `name` from your agent's `secret`. */
export const computeWebhookSecret = (secret: string, name: string) =>
  createHmac("sha256", secret).update(name).digest("hex");

/** @internal Checks in constant time whether a request's `received` secret or signature is the `expected` one. */
export const isMatchingSecret = (received: string | null, expected: string) =>
  received !== null &&
  timingSafeEqual(computeSha256(received), computeSha256(expected));

/** @internal What `requestProvider()` sends besides its path. */
export type ProviderRequest = {
  method?: string;
  headers?: Record<string, string>;
  body?: JsonObject;
};

/**
 * @internal Sends a JSON request to `provider` through `fetch`.
 *
 * @returns The response's body, or undefined if it's empty or what it names doesn't exist.
 * @throws {AgentJamError} If the provider answers with another error status.
 */
export const requestProvider = async <Body>(
  fetch: ConnectionFetch,
  provider: string,
  path: string,
  { method = "GET", headers = {}, body }: ProviderRequest = {},
) => {
  const response = await fetch(path, {
    method,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      ...headers,
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (response.status === 404) return undefined;

  const text = await response.text();
  if (!response.ok) {
    throw new AgentJamError(
      `${provider} answered ${response.status} for ${path}: ${text}`,
    );
  }

  return (text === "" ? undefined : JSON.parse(text)) as Body | undefined;
};

/** @internal The key a schedule webhook's events are dispatched under. */
export const constructWebhookKey = (provider: string, name: string) =>
  `${provider}:${name}`;

const constructScheduleWebhook = (
  schedule: TriggerSchedule,
  { url, secret }: ManagedWebhooksOptions,
): ScheduleWebhook => {
  const name = `${namePrefix}${computeSha256(schedule.id).toString("hex").slice(0, 16)}`;

  return { name, url, secret: computeWebhookSecret(secret, name) };
};

const reconcileSchedule = (
  reconcile: NonNullable<WebhookSubscriber["reconcile"]>,
  schedule: TriggerSchedule,
  context: TriggerContext,
  {
    watermarks = new MemoryWatermarkStore(),
    pollIntervalMinutes = 5,
    onError = console.error,
  }: ManagedWebhooksOptions,
) => {
  const poll = async (watermark: Watermark<ReconcileWatermark>) => {
    const startedAt = new Date().toISOString();
    const { since, checkedAt } = watermark.current;
    const from = Math.max(Date.parse(since), Date.parse(checkedAt) - overlapMs);

    for (const event of await reconcile(new Date(from), schedule, context)) {
      await context.fire(event);
    }

    await watermark.advance({ checkedAt: startedAt });
  };

  const now = new Date().toISOString();

  return pollSchedule<ReconcileWatermark>({
    schedule,
    watermarks,
    initial: { since: now, checkedAt: now },
    intervalMinutes: pollIntervalMinutes,
    target: `the ${schedule.trigger} events of schedule ${schedule.id}`,
    onError,
    poll,
  });
};

/**
 * @internal Builds a trigger that gives each schedule its own webhook at the provider while it's active, polls for
 * events a lost webhook would miss when the provider can list them, and removes the webhook once the schedule ends.
 */
export const constructManagedTrigger = <Event extends JsonObject>(
  subscriber: WebhookSubscriber,
  options: ManagedWebhooksOptions,
  event: z.ZodType<Event>,
): JsonTrigger<JsonObject, Event> => ({
  description: subscriber.description,
  config: subscriber.config,
  event: constructEventSchema(event),
  onScheduleActive: async (schedule, context) => {
    const webhook = constructScheduleWebhook(schedule, options);
    await subscriber.subscribe(webhook, schedule, context);

    const polling =
      subscriber.reconcile &&
      (await reconcileSchedule(
        subscriber.reconcile,
        schedule,
        context,
        options,
      ));

    return {
      eventKeys: [constructWebhookKey(subscriber.provider, webhook.name)],
      stop: async ({ reason }) => {
        polling?.stop();
        if (reason === "ended") {
          await subscriber.unsubscribe(webhook, schedule, context);
        }
      },
    };
  },
});

/**
 * @internal Builds the event source of a provider that sends each schedule webhook's name and secret as headers,
 * reading each verified request's events with `read`.
 */
export const constructHeaderWebhooks = (
  provider: string,
  secret: string,
  read: (payload: JsonObject) => TriggerEvent[],
): EventSource => ({
  receive: async (request) => {
    const { headers, body } = await readSourceRequest(request);
    const name = headers.get(subscriptionHeader) ?? "";
    const expected = computeWebhookSecret(secret, name);
    if (!isMatchingSecret(headers.get(secretHeader), expected)) {
      return {
        response: { status: 401, body: "Invalid webhook secret" },
        events: [],
      };
    }

    const eventKeys = [constructWebhookKey(provider, name)];
    const events = read(JSON.parse(body) as JsonObject);

    return {
      response: { status: 200 },
      events: events.map((event) => ({ type: "event", eventKeys, event })),
    };
  },
});
