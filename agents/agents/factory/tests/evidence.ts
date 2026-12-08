import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const START = Date.parse("2026-11-18T05:00:00.000Z");

const MINUTE_MS = 60_000;

export const DEPLOY_AT = "2026-11-18T05:18:00.000Z";

export const ERROR_ONSET = "2026-11-18T05:21:00Z";

export const LATENCY_ONSET = "2026-11-18T05:20:00Z";

export const ERROR_LINE =
  "TypeError: Cannot read properties of undefined (reading 'couponCode')";

export const STACK_TRACE = [
  ERROR_LINE,
  "    at applyCoupon (/app/releases/20261118051800/src/checkout/coupons.js:42:17)",
  "    at async handleCheckout (/app/releases/20261118051800/src/checkout/handler.js:88:5)",
  "    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)",
].join("\n");

const at = (minute: number, second = 0) =>
  new Date(START + minute * MINUTE_MS + second * 1000).toISOString();

const requestLogs = (minute: number) =>
  [0, 20, 40].map((second, index) => ({
    timestamp: at(minute, second),
    level: "info",
    service: "checkout",
    message: `GET /cart/${minute * 3 + index} 200 in ${12 + index}ms`,
    attributes: {},
  }));

const errorLogs = (minute: number) =>
  minute < 21
    ? []
    : Array.from({ length: 2 + Math.floor((minute - 21) / 6) }, (_, index) => ({
        timestamp: at(minute, 5 + index * 7),
        level: "error",
        service: "checkout",
        message: `${STACK_TRACE}\n order=${1000 + minute * 10 + index}`,
        attributes: {},
      }));

const jsonLines = (rows: unknown[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

/**
 * The evidence of one incident, as the factory's pull tools write it: a release of the checkout
 * service at 05:18 whose coupon code throws from 05:21, with the service's latency stepping up at
 * 05:20, an alert at 05:24, and Sentry events of the error from 05:21.
 *
 * @return Each file's path under the evidence directory, and its contents.
 */
export const incidentEvidence = (): Record<string, string> => {
  const minutes = Array.from({ length: 40 }, (_, minute) => minute);

  return {
    "logs/checkout.jsonl": jsonLines(
      minutes.flatMap((minute) => [
        ...requestLogs(minute),
        ...errorLogs(minute),
      ]),
    ),
    "metrics/latency.csv": [
      "timestamp,series,value",
      ...minutes.map(
        (minute) =>
          `${at(minute)},p99{service=checkout},${(minute < 20 ? 120 : 900) + (minute % 5) * 3}`,
      ),
      "",
    ].join("\n"),
    "alerts.json": JSON.stringify([
      {
        id: "datadog:1:2",
        provider: "datadog",
        ruleId: "1",
        title: "Checkout p99 latency high",
        status: "firing",
        severity: "critical",
        message: "p99 is above 800ms",
        changedAt: "2026-11-18T05:24:00.000Z",
        labels: { service: "checkout" },
      },
    ]),
    "deploys.json": JSON.stringify([
      {
        version: "checkout@4.2.0",
        deployedAt: "2026-11-18T03:10:00.000Z",
        environment: "production",
      },
      {
        version: "checkout@4.2.1",
        deployedAt: DEPLOY_AT,
        environment: "production",
      },
    ]),
    "sentry/events.jsonl": jsonLines(
      minutes
        .filter((minute) => minute >= 21)
        .map((minute) => ({
          id: `event-${minute}`,
          timestamp: at(minute, 4),
          title: ERROR_LINE,
          release: "checkout@4.2.1",
          environment: "production",
        })),
    ),
  };
};

export const writeIncidentEvidence = async (directory: string) => {
  await Promise.all(
    Object.entries(incidentEvidence()).map(async ([path, contents]) => {
      const file = join(directory, "evidence", path);

      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, contents);
    }),
  );
};
