import { DatadogLogAdapter } from "./adapters/datadog.js";
import { PostHogLogAdapter } from "./adapters/posthog.js";
import { SplunkLogAdapter } from "./adapters/splunk.js";
import type { LogAdapter, LogConnection } from "./types.js";

export const createLogAdapter = (connection: LogConnection): LogAdapter => {
  switch (connection.provider) {
    case "splunk":
      return new SplunkLogAdapter(connection);

    case "posthog":
      return new PostHogLogAdapter(connection);

    case "datadog":
      return new DatadogLogAdapter(connection);

    default: {
      const unsupportedProvider: never = connection;

      throw new Error(
        `Unsupported log provider: ${String(unsupportedProvider)}`,
      );
    }
  }
};
