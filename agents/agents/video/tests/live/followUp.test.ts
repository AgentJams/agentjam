import { artifactText } from "@agentjam/lib-testing";
import { MemoryRelay } from "@agentjam/sdk";
import { expect, it } from "vitest";
import { AGENT_NAME, MAKE_SKILL } from "../../src/agent/constants.js";
import { EDIT_PROJECT_FILE, EDITED_FILE } from "../../src/studio/constants.js";
import type { StudioReport } from "../../src/studio/types.js";
import {
  collectUpdates,
  connectLiveVideo,
  connectRequester,
  DEFAULT_EDIT_INSTRUCTIONS,
  liveFile,
  requiredEnv,
  saveArtifacts,
} from "./utils.js";

const BRIEF =
  "# Brief\n\nThis is a launch teaser for social media. Open on the main point and keep it brisk.";

const FOLLOW_UP_INSTRUCTIONS =
  "Keep everything else as it is, but make it black and white";

it("edits a video with a brief and an optional script, then revises it in a follow-up that attaches nothing", async () => {
  const network = new MemoryRelay();
  const video = await connectLiveVideo(network);
  const requester = await connectRequester(network);

  const scripts = process.env.LIVE_SCRIPT
    ? [await liveFile(process.env.LIVE_SCRIPT)]
    : [];

  const input = {
    instructions: process.env.LIVE_INSTRUCTIONS ?? DEFAULT_EDIT_INSTRUCTIONS,
  };

  try {
    const guided = await requester.propose(AGENT_NAME, "Edit this video", {
      skill: MAKE_SKILL,
      input,
      attachments: [
        await liveFile(requiredEnv("LIVE_VIDEO")),
        new File([BRIEF], "brief.md", { type: "text/markdown" }),
        ...scripts,
      ],
    });

    collectUpdates(guided);

    const guidedArtifacts = await guided.result();

    const guidedReport: StudioReport = JSON.parse(
      artifactText(guidedArtifacts, "qc.json"),
    );

    await saveArtifacts("guided", guidedArtifacts);

    expect(guidedReport.guidance.documents).toEqual([
      "brief.md",
      ...scripts.map(({ name }) => name),
    ]);

    expect(guidedReport.followUp).toBe(false);
    expect(guidedReport.project.delivered).toBe(true);

    const followUp = await requester.propose(AGENT_NAME, "Change the edit", {
      skill: MAKE_SKILL,
      input: { instructions: FOLLOW_UP_INSTRUCTIONS },
      follows: guided.id,
    });

    const updates = collectUpdates(followUp);
    const artifacts = await followUp.result();
    const report: StudioReport = JSON.parse(artifactText(artifacts, "qc.json"));

    await saveArtifacts("follow-up", artifacts);

    expect(updates).toContain("Opening the earlier edit...");
    expect(report.followUp).toBe(true);

    expect(artifacts.map(({ name }) => name)).toEqual(
      expect.arrayContaining([EDITED_FILE, EDIT_PROJECT_FILE, "qc.json"]),
    );
  } finally {
    await Promise.all([video, requester].map((agent) => agent.close()));
  }
});
