import {
  type Artifact,
  create,
  type OutgoingTask,
  type Relay,
} from "@agentjam/sdk";
import { openAsBlob } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { expect, vi } from "vitest";
import { AGENT_NAME } from "../../src/agent/constants.js";
import { AgentServices } from "../../src/agent/services.js";
import { ModelServices } from "../../src/model/services.js";

export const DEFAULT_EDIT_INSTRUCTIONS =
  "Add a title card, trim long pauses, and put a short text panel beside me when I make my main point";

export const requiredEnv = (name: string) => {
  const value = process.env[name];

  if (!value)
    throw new Error(
      `Set ${name} in agents/video/.env or the environment to run the live tests`,
    );

  return value;
};

export const liveFile = async (path: string) =>
  new File(
    [await openAsBlob(resolve(process.env.INIT_CWD ?? process.cwd(), path))],
    basename(path),
  );

export const REQUESTER_NAME = "live-requester";

export const connectLiveVideo = async (network: Relay) => {
  const handle = await create({
    name: AGENT_NAME,
    network,
    upsert: true,
    ...AgentServices.profile(),
  });

  return handle.connect(
    AgentServices.connection((model) => ModelServices.videoModels(model)),
  );
};

export const connectRequester = async (network: Relay) =>
  (
    await create({
      name: REQUESTER_NAME,
      network,
      description: "Runs the video agent's live tests",
    })
  ).connect({
    onMessage: () => "approve",
  });

export const collectUpdates = (task: OutgoingTask) => {
  const updates: string[] = [];

  void (async () => {
    for await (const event of task.events()) {
      if (event.type === "update") {
        updates.push(event.text);
        console.log(`[${task.id}] ${event.text}`);
      }
    }
  })().catch(() => {});

  return updates;
};

export const untilUpdate = (
  task: OutgoingTask,
  updates: string[],
  prefix: string,
) =>
  Promise.race([
    vi.waitFor(
      () =>
        expect(updates.some((update) => update.startsWith(prefix))).toBe(true),
      { timeout: 30 * 60_000, interval: 1000 },
    ),
    task.result().then(() => {
      throw new Error(
        `The task finished before publishing an update starting "${prefix}"`,
      );
    }),
  ]);

export const liveOutputDir = async (label: string) => {
  const outputDir = resolve(
    "edit-output",
    `live-${label}-${new Date().toISOString().replace(/[:.]/g, "-")}`,
  );

  await mkdir(outputDir, { recursive: true });

  return outputDir;
};

export const saveArtifacts = async (label: string, artifacts: Artifact[]) => {
  const outputDir = await liveOutputDir(label);

  await Promise.all(
    artifacts.map((artifact) =>
      artifact.type === "text"
        ? writeFile(
            join(outputDir, artifact.name ?? `${artifact.id}.txt`),
            artifact.text,
          )
        : artifact.save(join(outputDir, artifact.name)),
    ),
  );

  console.log(
    `Saved ${artifacts.map(({ name }) => name).join(", ")} to ${outputDir}`,
  );

  return outputDir;
};
