import { DatadogTelemetryAdapter } from "./adapters/datadog.js";
import { GrafanaTelemetryAdapter } from "./adapters/grafana.js";
import type { TelemetryAdapter, TelemetryConnection } from "./types.js";

export const createTelemetryAdapter = (
  connection: TelemetryConnection,
): TelemetryAdapter => {
  switch (connection.provider) {
    case "datadog":
      return new DatadogTelemetryAdapter(connection);

    case "grafana":
      return new GrafanaTelemetryAdapter(connection);

    default: {
      const unsupportedProvider: never = connection;

      throw new Error(
        `Unsupported telemetry provider: ${String(unsupportedProvider)}`,
      );
    }
  }
};
