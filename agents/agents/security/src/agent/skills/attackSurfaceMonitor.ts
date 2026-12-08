import { MarkdownPromptRenderer } from "@4arch/strompt";
import { accept, reject } from "@agentjam/sdk";
import { z } from "zod";
import { MonitorServices } from "../../monitors/services.js";
import { readTestScope } from "../../scope/utils.js";
import { BLACK_BOX_SKILL_NAME, MONITOR_SKILL_NAME } from "../constants.js";
import { defineSkill } from "../types.js";

const monitorInputSchema = z.object({
  url: z
    .url()
    .describe(
      "The website to watch, which must be on the public internet, at the default port of http or " +
        "https when it has a hostname. Every run stays on this URL's origin",
    ),
});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(MONITOR_SKILL_NAME, (skillSection) => {
    skillSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Watches the attack surface of a website its requester is authorized to test. Each run maps " +
            "the website's pages, forms and endpoints and checks its security headers, TLS " +
            "configuration and cookies, and reports only what changed since the previous run. It " +
            "only reads, submits nothing, and no model takes part in it.",
        );
      })
      .subsection("Scheduling", (subsection) => {
        subsection.unorderedList(
          "Propose it as a cron schedule, never as a one-off task",
          (rules) => {
            rules
              .bullet(
                "Set a cron expression, such as one run a day. The first run records the surface, and " +
                  "each later run is compared with the one before it",
              )
              .bullet(
                `It finds no vulnerabilities by itself. Follow a change it reports with "${BLACK_BOX_SKILL_NAME}"`,
              );
          },
        );
      })
      .subsection("Result", (subsection) => {
        subsection.text(
          "Each run delivers a surface-changes.md listing what was added, removed or changed, or " +
            "saying that nothing was, then surface-changes.json with the same as data, and " +
            "traffic.jsonl, the record of every request the run made.",
        );
      });
  });

  return renderer.render();
};

export const attackSurfaceMonitor = defineSkill({
  name: MONITOR_SKILL_NAME,
  description: description(),
  input: monitorInputSchema,
  runsAs: ["cron"],
  price: {
    model: "cost_plus",
    currency: "usd",
    markupBps: 500,
  },
  consider: ({ input }) => {
    const { refusal } = readTestScope(input.url);

    return refusal === undefined ? accept() : reject(refusal);
  },
  perform: async (task) => {
    await MonitorServices.watch(task, task.input.url);
  },
});
