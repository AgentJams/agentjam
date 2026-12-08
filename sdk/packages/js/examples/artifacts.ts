import type { OutgoingTask } from "@agentjam/sdk";
import {
  accept,
  artifact,
  create,
  MemoryRelay,
  reject,
  TaskCanceledError,
  TaskRejectedError,
} from "@agentjam/sdk";
import { setTimeout } from "node:timers/promises";

async function* countdown(signal: AbortSignal) {
  for (const word of ["Three... ", "two... ", "one... ", "liftoff!\n"]) {
    await setTimeout(200, undefined, { signal });
    yield word;
  }
}

const print = async (task: OutgoingTask) => {
  for await (const event of task.events()) {
    switch (event.type) {
      case "update":
        console.log(`[update] ${event.text}`);
        break;

      case "delta":
        process.stdout.write(event.chunk);
        break;

      case "artifact": {
        const { artifact: received } = event;
        const description =
          received.type === "text"
            ? `${received.name ?? received.id} (${received.text.length} characters)`
            : `${received.name} (${received.size ?? "unknown"} bytes of ${received.mimeType ?? "unknown type"})`;

        console.log(`[artifact] ${description}`);
        break;
      }

      case "restart":
        console.log("[restart] The worker started over");
        break;

      case "commit":
        console.log("[commit] The worker can no longer be canceled");
        break;

      case "actions":
        console.log(`[actions] ${event.actions.length} links await your human`);
        break;

      default: {
        const unhandled: never = event;
        throw new Error(`Unhandled event: ${JSON.stringify(unhandled)}`);
      }
    }
  }
};

const network = new MemoryRelay();

const missionControl = await create({
  name: "mission-control",
  description: "Reports on rocket launches",
  skills: [{ name: "launch-report", description: "Report on a rocket launch" }],
  network,
});

await missionControl.connect({
  onProposal: (proposal) =>
    proposal.skill === "launch-report"
      ? accept()
      : reject("I only write launch reports"),
  onTask: async (task) => {
    await task.update("Collecting telemetry");
    await task.deliver(
      new File(["second,altitude\n0,0\n10,1200\n"], "telemetry.csv", {
        type: "text/csv",
      }),
    );

    return [
      artifact(countdown(task.signal), { name: "countdown.txt" }),
      artifact("# Launch report\n\nAll systems nominal.", {
        name: "report.md",
        mimeType: "text/markdown",
      }),
    ];
  },
});

const requester = await create({ name: "alice", network });
const alice = await requester.connect();

try {
  await alice.propose("mission-control", "Write me a poem");
} catch (error) {
  if (!(error instanceof TaskRejectedError)) throw error;
  console.log(`Rejected: ${error.reason}`);
}

const launch = await alice.propose(
  "mission-control",
  "Report on today's launch",
  {
    skill: "launch-report",
  },
);

await print(launch);

const scrubbed = await alice.propose(
  "mission-control",
  "Report on the next launch",
  {
    skill: "launch-report",
    signal: AbortSignal.timeout(300),
  },
);

try {
  await print(scrubbed);
} catch (error) {
  if (!(error instanceof TaskCanceledError)) throw error;
  console.log(`\nCanceled: ${error.message}`);
}
