import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BRANCH_LIST_TIMEOUT_MS,
  CALLS_ALLOWED_PAST_CEILING,
  DEV_CHECKS,
  EDITING_TOOLS,
  FAILED_EXIT_CODE,
  GATE_FILE,
  GATE_FLAG,
  LEDGER_FILE,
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
} from "./types.js";
import {
  clockNote,
  clockOf,
  constructChangeEntry,
  countMemoryKills,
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
 * It decides whether work pi calls finished is finished: the run's output files, its acceptance
 * rows, the manifest of the pull requests it splits its work into, if it wrote one, the
 * repository's own checks and a secret scan are checked in that order, and the first to
 * find something wrong sends pi back to work with what it found. Work is delivered whatever the
 * checks find once the finish has been refused as often as it may be, or the run's time or money
 * is up, and a run past its time ceiling is delivered without the repository's checks, which
 * could outlast it. It also ends every tool result with how much of both is used, and with a
 * warning when something pi ran was killed for running out of memory, holds a run that must keep
 * a ledger to writing its rows before it edits the repository, and hands pi each change the
 * requester sent as a message of its own at the end of a turn or before a finish, unless pi asked
 * a question.
 *
 * INVARIANT: the gate holds no secret and reaches no network. It reads the task directory, the
 * manifest and the checkout's branch names, runs `dev`, writes `gate.json` beside the ledger for
 * the host to read, and moves each change it hands pi from the pending directory to the delivered
 * one.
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
      { cwd, timeout: BRANCH_LIST_TIMEOUT_MS },
    );

    return manifestProblem(rules, taskDirectory, stdout.split("\n"));
  };

  const checksOf = (
    {
      outputs,
      shapes,
      ledger,
      checks,
      taskDirectory,
      manifest,
      ...budget
    }: GateOptions,
    context: PiContext,
    unchecked: string[],
  ): GateCheck[] => {
    const late = pastCeiling({
      startedAt,
      spentCents: state.spentCents,
      ...budget,
    });

    if (checks && late) {
      unchecked.push(
        "The run was past its time ceiling, so `dev check` and the secret scan didn't run on the final change.",
      );
    }

    return [
      async () => outputsProblem(outputs, shapes, taskDirectory),
      async () => (ledger ? ledgerProblem(taskDirectory) : undefined),
      async () => manifest && checkManifest(manifest, taskDirectory, context),
      ...(checks && !late
        ? DEV_CHECKS.map((check) => () => ran(check, context, unchecked))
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

    for (const check of checksOf(gateOptions, context, unchecked)) {
      const problem = await check();

      if (problem === undefined) {
        continue;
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

      return {
        entries: [
          ...entries,
          {
            type: "custom_message",
            customType: REFUSAL_MESSAGE_TYPE,
            content: `You aren't finished: ${problem}\n\n${refusalsNote(state, gateOptions)}`,
            display: false,
          },
        ],
        continue: true,
      };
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
