import { MemoryRelay } from "@agentjam/sdk";
import { expect, it } from "vitest";
import { AGENT_NAME, MAKE_SKILL } from "../../src/agent/constants.js";
import {
  collectUpdates,
  connectLiveVideo,
  connectRequester,
  DEFAULT_EDIT_INSTRUCTIONS,
  liveFile,
  requiredEnv,
  saveArtifacts,
  untilUpdate,
} from "./utils.js";

it("finishes an edit in the same sandbox after the agent's session leaves while its shots are being built", async () => {
  const network = new MemoryRelay();
  const sessions = [await connectLiveVideo(network)];
  const requester = await connectRequester(network);

  try {
    const task = await requester.propose(AGENT_NAME, "Edit this video", {
      skill: MAKE_SKILL,
      input: {
        instructions:
          process.env.LIVE_INSTRUCTIONS ?? DEFAULT_EDIT_INSTRUCTIONS,
      },
      attachments: [await liveFile(requiredEnv("LIVE_VIDEO"))],
    });

    const updates = collectUpdates(task);

    await untilUpdate(task, updates, "Building ");
    await sessions[0]!.close();

    sessions.push(await connectLiveVideo(network));

    const artifacts = await task.result();

    await saveArtifacts("resume", artifacts);

    expect(updates).toContain(
      "Picking the edit up where the interrupted attempt left off...",
    );

    expect(
      updates.filter((update) => update.startsWith("Reading ")),
    ).toHaveLength(1);

    expect(
      updates.filter((update) => update === "Starting the editing sandbox..."),
    ).toHaveLength(1);

    expect(artifacts.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["edited.mp4", "qc.json"]),
    );
  } finally {
    await Promise.all([requester, ...sessions].map((agent) => agent.close()));
  }
});
