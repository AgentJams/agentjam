import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CALLS_ALLOWED_PAST_CEILING,
  DESCRIPTION_REFUSAL_FILE,
  DEV_CHECKS,
  EDITING_TOOLS,
  FAILED_EXIT_CODE,
  GATE_FILE,
  GATE_FLAG,
  GIT_TIMEOUT_MS,
  LEDGER_FILE,
  OWN_DEV_PATHS,
  REFUSAL_MESSAGE_TYPE,
} from "./constants.js";
import type {
  DevCheck,
  GateCheck,
  GateOptions,
  GateOutcome,
  GateState,
  ManifestRules,
  PiApi,
  PiContext,
  SettleProposal,
} from "./types.js";
import {
  clockNote,
  clockOf,
  constructChangeEntry,
  countMemoryKills,
  descriptionProblem,
  editsRepository,
  ledgerProblem,
  manifestProblem,
  memoryKillNote,
  outputsProblem,
  parseOptions,
  pastCeiling,
  readRows,
  refusalsNote,
  shortened,
  takeChanges,
  timeIsUp,
  tracksOwnDev,
} from "./utils.js";

const recordOutcome = (
  { taskDirectory }: GateOptions,
  outcome: GateOutcome,
) => {
  try {
    writeFileSync(
      path.join(taskDirectory, GATE_FILE),
      `${JSON.stringify(outcome, null, 1)}\n`,
    );
  } catch {
    return;
  }
};

const recordMarker = (taskDirectory: string, marker: string) => {
  try {
    writeFileSync(path.join(taskDirectory, marker), "");

    return true;
  } catch {
    return false;
  }
};

const refuse = (entries: unknown[], content: string): SettleProposal => ({
  entries: [
    ...entries,
    {
      type: "custom_message",
      customType: REFUSAL_MESSAGE_TYPE,
      content,
      display: false,
    },
  ],
  continue: true,
});

const deliverChanges = (
  { changesDirectory, ledger, questionFile }: GateOptions,
  entries: unknown[],
) => {
  if (changesDirectory === undefined || existsSync(questionFile)) {
    return undefined;
  }

  const changes = takeChanges(changesDirectory);

  return changes.length === 0
    ? undefined
    : {
        entries: [
          ...entries,
          ...changes.map((text) => constructChangeEntry(text, ledger)),
        ],
        continue: true,
      };
};

/**
 * The finish gate, a pi extension the host loads with `-e` and configures with `--gate '<json>'`.
 * It decides whether work pi calls finished is finished: the run's output files, its pull
 * request descriptions, its acceptance rows, the manifest of the pull requests it splits its work
 * into, if it wrote one, the repository's own checks and a secret scan are checked in that order,
 * and the first to find something wrong sends pi back to work with what it found. Work is
 * delivered whatever the checks find once the finish has been refused as often as it may be, or
 * the run's time or money is up, and a run past its time ceiling is delivered without the
 * repository's checks, which could outlast it. A description that cites `dev` in its code is
 * refused once a task, outside that count, unless the repository has a `dev` of its own, so a
 * false positive costs one rewrite and never blocks delivery. It also ends every tool result with
 * how much of both is used, and with a warning when something pi ran was killed for running out
 * of memory, holds a run that must keep a ledger to writing its rows before it edits the
 * repository, and hands pi each change the requester sent as a message of its own at the end of a
 * turn or before a finish, unless pi asked a question.
 *
 * INVARIANT: the gate holds no secret and reaches no network. It reads the task directory, the
 * descriptions, the manifest, the checkout's branch names and whether it tracks a `dev`, runs
 * `dev`, writes `gate.json` beside the ledger for the host to read and a marker once it refused a
 * description, and moves each change it hands pi from the pending directory to the delivered one.
 *
 * @param pi pi's extension API.
 */
export default function gate(pi: PiApi) {
  const startedAt = Date.now();

  const state: GateState = {
    refusals: 0,
    reminders: 0,
    spentCents: 0,
    callsPastCeiling: 0,
    memoryKills: undefined,
  };

  const options = () => parseOptions(pi.getFlag(GATE_FLAG));

  const ran = async (
    { command, timeout, advice }: DevCheck,
    { cwd }: PiContext,
    unchecked: string[],
  ) => {
    const name = `\`dev ${command.join(" ")}\``;

    try {
      const { code, stdout, stderr, killed } = await pi.exec("dev", command, {
        cwd,
        timeout,
      });

      // WARNING: a command pi killed at its timeout has no exit code of its own. pi reports 128
      // plus the signal's number for it, and reported 0 before 1.6.0, so `killed` is read first.
      if (killed) {
        unchecked.push(
          `${name} didn't finish within ${timeout / 60_000} minutes, so it checked nothing.`,
        );
      } else if (code === FAILED_EXIT_CODE) {
        return `${name} failed:\n${shortened(`${stdout}${stderr}`.trim())}\n${advice}`;
      } else if (code !== 0) {
        unchecked.push(
          `${name} couldn't run, so it checked nothing: ${shortened(`${stdout}${stderr}`.trim())}`,
        );
      }
    } catch (error) {
      unchecked.push(
        `${name} couldn't run, so it checked nothing: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return undefined;
  };

  const checkManifest = async (
    rules: ManifestRules,
    taskDirectory: string,
    { cwd }: PiContext,
  ) => {
    if (!existsSync(rules.file)) return undefined;

    const { stdout } = await pi.exec(
      "git",
      ["for-each-ref", "--format=%(refname:short)", "refs/heads/"],
      { cwd, timeout: GIT_TIMEOUT_MS },
    );

    return manifestProblem(rules, taskDirectory, stdout.split("\n"));
  };

  const checkDescriptions = async (
    descriptions: string[],
    taskDirectory: string,
    { cwd }: PiContext,
  ) => {
    const problem = descriptionProblem(descriptions, taskDirectory);

    if (problem === undefined) return undefined;

    const { code, stdout } = await pi.exec(
      "git",
      ["ls-files", "--stage", "--", ...OWN_DEV_PATHS],
      { cwd, timeout: GIT_TIMEOUT_MS },
    );

    return code === 0 && !tracksOwnDev(stdout) ? problem : undefined;
  };

  const checksOf = (
    gateOptions: GateOptions,
    context: PiContext,
    unchecked: string[],
  ): GateCheck[] => {
    const {
      outputs,
      shapes,
      ledger,
      checks,
      taskDirectory,
      manifest,
      descriptions = [],
    } = gateOptions;

    const clock = clockOf(gateOptions, state, startedAt);
    const late = pastCeiling(clock);

    const describes =
      descriptions.length > 0 &&
      !timeIsUp(clock) &&
      !existsSync(path.join(taskDirectory, DESCRIPTION_REFUSAL_FILE));

    if (checks && late) {
      unchecked.push(
        "The run was past its time ceiling, so `dev check` and the secret scan didn't run on the final change.",
      );
    }

    return [
      { find: async () => outputsProblem(outputs, shapes, taskDirectory) },
      ...(describes
        ? [
            {
              find: () =>
                checkDescriptions(descriptions, taskDirectory, context),
              onceMarker: DESCRIPTION_REFUSAL_FILE,
            },
          ]
        : []),
      {
        find: async () => (ledger ? ledgerProblem(taskDirectory) : undefined),
      },
      {
        find: async () =>
          manifest && checkManifest(manifest, taskDirectory, context),
      },
      ...(checks && !late
        ? DEV_CHECKS.map((check) => ({
            find: () => ran(check, context, unchecked),
          }))
        : []),
    ];
  };

  pi.registerFlag(GATE_FLAG, {
    description: "The finish gate's options, as JSON",
    type: "string",
    default: "",
  });

  pi.on("message_end", async ({ message }) => {
    if (message.role === "assistant") {
      state.spentCents += (message.usage?.cost?.total ?? 0) * 100;
    }
  });

  pi.on("tool_call", async ({ toolName, input }, { cwd }) => {
    const gateOptions = options();

    if (gateOptions === undefined) {
      return undefined;
    }

    state.memoryKills ??= countMemoryKills(gateOptions.memoryCgroup);

    if (timeIsUp(clockOf(gateOptions, state, startedAt))) {
      state.callsPastCeiling += 1;

      return state.callsPastCeiling > CALLS_ALLOWED_PAST_CEILING
        ? {
            block: true,
            reason:
              "Time is up. Stop here, and end with what is done and what remains.",
            terminate: true,
          }
        : undefined;
    }

    const lacksRows =
      gateOptions.ledger &&
      EDITING_TOOLS.includes(toolName) &&
      editsRepository(cwd, input) &&
      state.reminders < gateOptions.maxRefusals &&
      (readRows(path.join(gateOptions.taskDirectory, LEDGER_FILE)) ?? [])
        .length === 0;

    if (!lacksRows) {
      return undefined;
    }

    state.reminders += 1;

    return {
      block: true,
      reason:
        'Write the acceptance rows before you change the code: run `dev ledger add "<what must be true once ' +
        'this task is done>"` once per row, then make this edit again.',
    };
  });

  pi.on("tool_result", async ({ content }) => {
    const gateOptions = options();

    if (gateOptions === undefined) {
      return undefined;
    }

    const kills = countMemoryKills(gateOptions.memoryCgroup);

    const killed =
      kills !== undefined &&
      state.memoryKills !== undefined &&
      kills > state.memoryKills;

    state.memoryKills = kills;

    const notes = [
      ...(killed ? [memoryKillNote(gateOptions.memoryCgroup)] : []),
      clockNote(clockOf(gateOptions, state, startedAt)),
    ];

    return {
      content: [
        ...content,
        ...notes.map((note) => ({ type: "text", text: `\n${note}` })),
      ],
    };
  });

  pi.on("turn_end", async ({ outcome, entries }) => {
    const gateOptions = options();

    if (gateOptions === undefined || outcome !== "completed") {
      return undefined;
    }

    return deliverChanges(gateOptions, entries);
  });

  pi.on("agent_before_settle", async ({ outcome, entries }, context) => {
    const gateOptions = options();

    if (
      gateOptions === undefined ||
      outcome !== "completed" ||
      existsSync(gateOptions.questionFile)
    ) {
      return undefined;
    }

    const steered = deliverChanges(gateOptions, entries);

    if (steered) return steered;

    const forced =
      state.refusals >= gateOptions.maxRefusals ||
      timeIsUp(clockOf(gateOptions, state, startedAt));

    const overridden: string[] = [];
    const unchecked: string[] = [];

    for (const { find, onceMarker } of checksOf(
      gateOptions,
      context,
      unchecked,
    )) {
      const problem = await find();

      if (problem === undefined) {
        continue;
      }

      if (onceMarker !== undefined) {
        if (!recordMarker(gateOptions.taskDirectory, onceMarker)) continue;

        recordOutcome(gateOptions, {
          finished: false,
          forced,
          refusals: state.refusals,
          overridden: [],
        });

        return refuse(entries, `You aren't finished: ${problem}`);
      }

      if (forced) {
        overridden.push(problem);
        continue;
      }

      state.refusals += 1;

      recordOutcome(gateOptions, {
        finished: false,
        forced,
        refusals: state.refusals,
        overridden: [problem],
      });

      return refuse(
        entries,
        `You aren't finished: ${problem}\n\n${refusalsNote(state, gateOptions)}`,
      );
    }

    recordOutcome(gateOptions, {
      finished: true,
      forced,
      refusals: state.refusals,
      overridden: [...overridden, ...unchecked],
    });

    return undefined;
  });
}
