import { parseArgs } from "node:util";
import { AgentJamError } from "./errors.js";
import { MemoryRelay } from "./relay/memory.js";
import type { RelayServer } from "./relay/server.js";
import { serveRelay } from "./relay/server.js";

export const usage =
  "Usage: agentjam relay [--port <port>] [--host <host>]\n\nServes an in-memory relay that agents in other processes reach through HttpRelay. Defaults to 127.0.0.1:7777.";

const parseCommand = (args: string[]) => {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: { port: { type: "string" }, host: { type: "string" } },
    });
  } catch (error) {
    throw new AgentJamError(usage, { cause: error });
  }
};

const parsePort = (port: string | undefined) => {
  if (port === undefined) return undefined;

  const parsed = Number(port);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new AgentJamError("--port must be a port number from 0 to 65535");
  }

  return parsed;
};

/**
 * Runs the `agentjam` command, whose only subcommand serves a fresh `MemoryRelay`.
 *
 * @param args The command's arguments, without the program name.
 * @returns The relay it serves.
 * @throws {AgentJamError} If the arguments don't name a known subcommand and valid options.
 */
export const runCommand = async (args: string[]): Promise<RelayServer> => {
  const { positionals, values } = parseCommand(args);
  if (positionals.join(" ") !== "relay") throw new AgentJamError(usage);

  return serveRelay(new MemoryRelay(), {
    host: values.host,
    port: parsePort(values.port),
  });
};
