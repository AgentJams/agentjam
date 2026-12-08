import type { AccountRevocation } from "./providers.js";
import type { JsonObject, TriggerEvent } from "./types.js";

/** A provider's webhook request, as a web `Request` or the headers and raw body any server framework hands over. */
export type SourceRequest =
  | Request
  | {
      headers: Headers | Record<string, string | string[] | undefined>;
      /** The body exactly as the provider sent it, since providers sign the raw bytes. */
      body: string | Uint8Array;
    };

/** A webhook request's headers and raw body, read the same way whichever shape it came in. */
export type ReceivedRequest = { headers: Headers; body: string };

/** The answer an event source's endpoint sends back to the provider. */
export type SourceResponse = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
};

/**
 * What a provider's webhook reported: an event to dispatch under its keys, or an account that lost access
 * with the provider, such as a workspace that uninstalled the app.
 */
export type SourceEvent =
  | { type: "event"; eventKeys: string[]; event: TriggerEvent }
  | ({ type: "revoked"; provider: string } & AccountRevocation);

/** The answer to a webhook request and the events it carried. */
export type SourceDelivery = {
  response: SourceResponse;
  events: SourceEvent[];
};

/**
 * Reads a provider's webhook requests into events, such as `slackEvents()`. Pass one to `agent.receiveEvents()`.
 * It verifies each request itself, answering one it can't verify with an error response and no events.
 */
export interface EventSource {
  /**
   * Verifies a webhook request and reads the events it carries.
   *
   * @param request The provider's request. `readSourceRequest()` reads either shape.
   * @returns The answer to send the provider, and the events to dispatch or revoke.
   */
  receive(request: SourceRequest): Promise<SourceDelivery>;
}

/** @internal The most keys a schedule subscribes to, or an event is dispatched under. */
export const maxEventKeys = 20;

/** @internal The most characters an event key may have. */
export const maxEventKeyLength = 256;

/** @internal The most bytes of JSON an event's `data` may take. */
export const maxEventDataBytes = 64 * 1024;

/** @internal Measures `value` as the bytes of its JSON. */
export const computeJsonBytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value));

/**
 * @internal Builds an event's data from `fields` with `construct`, leaving the largest fields out until its JSON fits.
 * `construct` gets the fields kept and the names of those left out.
 */
export const fitLargestFields = <Data>(
  fields: JsonObject,
  construct: (kept: JsonObject, omitted: string[]) => Data,
): Data => {
  const largestFirst = Object.entries(fields)
    .map(([field, value]) => ({ field, bytes: computeJsonBytes(value) }))
    .toSorted((first, second) => second.bytes - first.bytes);

  const omitted: string[] = [];
  let fitted = construct(fields, []);
  for (const { field } of largestFirst) {
    if (computeJsonBytes(fitted) <= maxEventDataBytes) break;

    omitted.push(field);
    const kept = Object.entries(fields).filter(
      ([name]) => !omitted.includes(name),
    );
    fitted = construct(Object.fromEntries(kept), [...omitted]);
  }

  return fitted;
};

const isWebRequest = (request: SourceRequest): request is Request =>
  "text" in request && typeof request.text === "function";

const constructHeaders = (
  headers: Headers | Record<string, string | string[] | undefined>,
) => {
  if (headers instanceof Headers) return headers;

  return new Headers(
    Object.entries(headers).flatMap(([name, value]) =>
      value === undefined
        ? []
        : [[name, Array.isArray(value) ? value.join(", ") : value]],
    ),
  );
};

/**
 * Reads a webhook request's headers and raw body, whichever shape it came in, for an `EventSource` to verify.
 *
 * @param request A web `Request`, or the headers and raw body a server framework hands over.
 * @returns The request's headers and its body as text.
 */
export const readSourceRequest = async (
  request: SourceRequest,
): Promise<ReceivedRequest> => {
  if (isWebRequest(request)) {
    return { headers: request.headers, body: await request.text() };
  }

  const body =
    typeof request.body === "string"
      ? request.body
      : new TextDecoder().decode(request.body);

  return { headers: constructHeaders(request.headers), body };
};
