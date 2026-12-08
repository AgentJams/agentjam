import { Database } from "@agentjam/lib-database";
import {
  MongoTraceStore,
  Trace,
  TraceConversation,
  TraceEvent,
  traceLines,
} from "@agentjam/lib-traces";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [agent, taskId, ...flags] = process.argv.slice(2);

if (agent === undefined || taskId === undefined) {
  console.error("Usage: pnpm trace <agent> <taskId> [--json]");
  process.exit(1);
}

const envFile = fileURLToPath(
  new URL(`../agents/${agent}/.env`, import.meta.url),
);

if (process.env.MONGODB_URI === undefined && existsSync(envFile))
  process.loadEnvFile(envFile);

const uri = process.env.MONGODB_URI;

if (!uri) {
  console.error(`No MONGODB_URI is set, nor in agents/${agent}/.env`);
  process.exit(1);
}

const database = new Database();

const store = new MongoTraceStore({
  traces: database.model(Trace),
  events: database.model(TraceEvent),
  conversations: database.model(TraceConversation),
});

// WARNING: `database.connect` would sync the trace collections' indexes in the agent's database, which only the
// agent itself should do, so this opens the connection alone.
await database.connection.openUri(uri);

try {
  const trace = await store.trace(taskId);

  if (trace === null) {
    console.error(`${agent} has no trace of ${taskId}, or it expired`);
    process.exitCode = 1;
  } else {
    const events = await store.events(taskId);

    console.log(
      flags.includes("--json")
        ? JSON.stringify(
            {
              trace,
              events,
              conversations: await store.conversations(taskId),
            },
            null,
            2,
          )
        : traceLines(trace, events).join("\n"),
    );
  }
} finally {
  await database.disconnect();
}
