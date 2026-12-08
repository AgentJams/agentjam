#!/usr/bin/env node
import { runCommand } from "./cli.js";
import { describeError } from "./errors.js";

try {
  const server = await runCommand(process.argv.slice(2));
  console.log(`AgentJam relay listening at ${server.url}`);

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void server.close());
  }
} catch (error) {
  console.error(describeError(error));
  process.exitCode = 1;
}
