import { type Artifact, create, MemoryRelay } from "@agentjam/sdk";
import { openAsBlob } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { AGENT_NAME, MAKE_SKILL } from "./agent/constants.js";
import { AgentServices } from "./agent/services.js";
import { ModelServices } from "./model/services.js";

const commandArguments = process.argv.slice(2);
const onCanvas = commandArguments[0] === "--canvas";

const [source, instructions, ...filePaths] = onCanvas
  ? commandArguments.slice(1)
  : commandArguments;

if (source === undefined || instructions === undefined) {
  console.error(
    'Usage: pnpm --filter agentjam-video make:local <video | --canvas SECONDS[:ASPECT]> "<instructions>" ' +
      "[image, code, document or edit-project.zip ...]",
  );

  process.exit(1);
}

const parseCanvas = (spec: string) => {
  const [durationSeconds, aspect] = spec.split(":");

  return { durationSeconds: Number(durationSeconds), aspect };
};

const fromInvocation = (path: string) =>
  // WARNING: pnpm runs package scripts from the package's directory, so paths resolve against where the command was typed.
  resolve(process.env.INIT_CWD ?? process.cwd(), path);

const localFile = async (path: string) =>
  new File([await openAsBlob(fromInvocation(path))], basename(path));

const saveArtifact = (outputDir: string, artifact: Artifact) =>
  artifact.type === "text"
    ? writeFile(
        join(outputDir, artifact.name ?? `${artifact.id}.txt`),
        artifact.text,
      )
    : artifact.save(join(outputDir, artifact.name));

const network = new MemoryRelay();

const video = await (
  await create({ name: AGENT_NAME, network, ...AgentServices.profile() })
).connect(
  AgentServices.connection((model) => ModelServices.videoModels(model)),
);

const requester = await (
  await create({
    name: "local-editor",
    network,
    description: "Edits a local video",
  })
).connect({
  onMessage: () => "approve",
});

try {
  const task = await requester.propose(AGENT_NAME, "Make this video", {
    skill: MAKE_SKILL,
    input: {
      instructions,
      checkpoints: process.env.EDIT_CHECKPOINTS ?? "none",
      ...(onCanvas && { canvas: parseCanvas(source) }),
    },
    attachments: await Promise.all(
      (onCanvas ? filePaths : [source, ...filePaths]).map(localFile),
    ),
  });

  for await (const event of task.events()) {
    if (event.type === "update") console.log(event.text);
  }

  const artifacts = await task.result();

  const outputDir = fromInvocation(
    join("edit-output", new Date().toISOString().replace(/[:.]/g, "-")),
  );

  await mkdir(outputDir, { recursive: true });

  await Promise.all(
    artifacts.map((artifact) => saveArtifact(outputDir, artifact)),
  );

  console.log(
    `Saved ${artifacts.map(({ name }) => name).join(", ")} to ${outputDir}`,
  );
} finally {
  await Promise.all([video, requester].map((agent) => agent.close()));
}
