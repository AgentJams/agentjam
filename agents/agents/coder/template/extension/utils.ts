import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import path from "node:path";
import {
  ACCEPTANCE_EXAMPLE,
  CHANGE_MESSAGE_TYPE,
  CHECKS_FILE,
  CLOSING_FENCE_PATTERN,
  CODE_SPAN_PATTERN,
  DELIVERED_CHANGES,
  DEV_SUBCOMMANDS,
  EXECUTABLE_MODES,
  FENCE_PATTERN,
  LEDGER_FILE,
  MANIFEST_BASE,
  MANIFEST_EXAMPLE,
  MANIFEST_ID_PATTERN,
  MAX_PROBLEM_CHARS,
  MEMORY_EVENTS_FILE,
  MEMORY_LIMIT_FILE,
  OUTPUT_SHAPES,
  OWN_DEV_PATHS,
  PENDING_CHANGES,
  PLAN_EXAMPLE,
  PROVE_FILE,
  SEEDED_LEDGER_FILE,
  SHELL_PROMPT_PATTERN,
} from "./constants.js";
import type {
  CustomMessageEntry,
  GateClock,
  GateOptions,
  GateState,
  LedgerRow,
  ManifestEntry,
  ManifestRules,
  OutputShape,
} from "./types.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isManifestRules = (value: unknown): value is ManifestRules =>
  isRecord(value) &&
  typeof value.file === "string" &&
  typeof value.branchPrefix === "string" &&
  typeof value.descriptionsDirectory === "string" &&
  typeof value.maxPullRequests === "number";

/**
 * Reads the gate's options from its flag.
 *
 * @param flag The flag's value, which is JSON when the host set it.
 * @return The options, or undefined when the flag is unset or isn't the options, so a pi started
 * without the host's flag runs ungated.
 */
export const parseOptions = (
  flag: string | boolean | undefined,
): GateOptions | undefined => {
  if (typeof flag !== "string" || flag === "") {
    return undefined;
  }

  try {
    const json: unknown = JSON.parse(flag);

    if (!isRecord(json)) {
      return undefined;
    }

    const {
      taskDirectory,
      questionFile,
      outputs,
      shapes,
      ledger,
      checks,
      maxRefusals,
      memoryCgroup,
      targetMs,
      ceilingMs,
      maxCents,
      changesDirectory,
      manifest,
      descriptions,
    } = json;

    const valid =
      typeof taskDirectory === "string" &&
      typeof questionFile === "string" &&
      Array.isArray(outputs) &&
      outputs.every((output) => typeof output === "string") &&
      isRecord(shapes) &&
      Object.values(shapes).every((shape) =>
        OUTPUT_SHAPES.includes(shape as OutputShape),
      ) &&
      typeof ledger === "boolean" &&
      typeof checks === "boolean" &&
      typeof memoryCgroup === "string" &&
      (changesDirectory === undefined ||
        typeof changesDirectory === "string") &&
      (manifest === undefined || isManifestRules(manifest)) &&
      (descriptions === undefined ||
        (Array.isArray(descriptions) &&
          descriptions.every(
            (description) => typeof description === "string",
          ))) &&
      [maxRefusals, targetMs, ceilingMs, maxCents].every(
        (value) => typeof value === "number" && value >= 0,
      );

    return valid ? (json as unknown as GateOptions) : undefined;
  } catch {
    return undefined;
  }
};

export const clockOf = (
  { targetMs, ceilingMs, maxCents }: GateOptions,
  { spentCents }: GateState,
  startedAt: number,
): GateClock => ({ startedAt, targetMs, ceilingMs, spentCents, maxCents });

export const pastCeiling = (
  { startedAt, ceilingMs }: GateClock,
  now = Date.now(),
) => now - startedAt >= ceilingMs;

export const timeIsUp = (clock: GateClock, now = Date.now()) =>
  pastCeiling(clock, now) || clock.spentCents >= clock.maxCents;

const minutes = (ms: number) => {
  const seconds = Math.max(0, Math.round(ms / 1000));

  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export const clockNote = (clock: GateClock, now = Date.now()) => {
  const elapsed = now - clock.startedAt;

  const standing = timeIsUp(clock, now)
    ? "time is up"
    : elapsed >= clock.targetMs
      ? "past the target, wrap up"
      : `target ${minutes(clock.targetMs)}`;

  // INVARIANT: up to the semicolon this is the line `clockNote` of `@agentjam/lib-harness` writes
  // for the same clock, which the extension can't import inside the sandbox.
  return (
    `[${minutes(elapsed)} used, ${standing}, ceiling ${minutes(clock.ceilingMs)}; ` +
    `${dollars(clock.spentCents)} of ${dollars(clock.maxCents)} spent]`
  );
};

const readCgroupFile = (cgroup: string, file: string) => {
  try {
    return readFileSync(path.join(cgroup, file), "utf8");
  } catch {
    return undefined;
  }
};

export const countMemoryKills = (cgroup: string) => {
  const count = readCgroupFile(cgroup, MEMORY_EVENTS_FILE)?.match(
    /^oom_kill (\d+)$/m,
  )?.[1];

  return count === undefined ? undefined : Number(count);
};

export const memoryKillNote = (cgroup: string) => {
  const limit = Number(readCgroupFile(cgroup, MEMORY_LIMIT_FILE));

  const memory =
    Number.isFinite(limit) && limit > 0
      ? `the ${(limit / 2 ** 30).toFixed(1)} GiB of memory`
      : "the memory";

  return (
    `[Something you ran was killed for using up ${memory} everything you run shares. Run one command ` +
    "at a time in the foreground, and keep test runs to the files or test names that bear on the work.]"
  );
};

export const refusalsNote = (
  { refusals }: GateState,
  { maxRefusals }: GateOptions,
) => {
  const left = maxRefusals - refusals;

  // INVARIANT: this is the wording of `refusalsNote` in `@agentjam/lib-harness`.
  return left > 0
    ? `finish can be refused ${left} more ${left === 1 ? "time" : "times"} before the work is delivered as it stands.`
    : "The next finish delivers the work as it stands.";
};

export const shortened = (text: string) =>
  text.length > MAX_PROBLEM_CHARS
    ? `[...]\n${text.slice(-MAX_PROBLEM_CHARS)}`
    : text;

export const readRows = (file: string): LedgerRow[] | undefined => {
  try {
    const json: unknown = JSON.parse(readFileSync(file, "utf8"));
    const rows = isRecord(json) ? json.rows : undefined;

    if (!Array.isArray(rows)) {
      return undefined;
    }

    return rows.every(
      (row): row is LedgerRow =>
        isRecord(row) &&
        typeof row.id === "string" &&
        typeof row.text === "string",
    )
      ? rows.map(({ id, text }) => ({ id, text }))
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Finds what is wrong with the acceptance rows a run's work is held to.
 *
 * @param taskDirectory The task directory, which holds the ledger and the requester's attachments.
 * @return What the model must fix, or undefined when the ledger has rows, each with its own id and
 * a text, and still holds every row the requester handed over as it was.
 */
export const ledgerProblem = (taskDirectory: string) => {
  const file = path.join(taskDirectory, LEDGER_FILE);
  const rows = readRows(file);
  const seeded = readRows(path.join(taskDirectory, SEEDED_LEDGER_FILE)) ?? [];

  if (rows === undefined || rows.length === 0) {
    return (
      `${file} holds no acceptance rows. Write what must be true once this task is done, one row ` +
      'each, with `dev ledger add "<what must be true>"`, then check your change against every row.'
    );
  }

  const ids = rows.map(({ id }) => id);
  const repeated = ids.filter((id, index) => ids.indexOf(id) !== index);

  const blank = rows
    .filter(({ id, text }) => id.trim() === "" || text.trim() === "")
    .map(({ id }) => id || "(no id)");

  const changed = seeded
    .filter(({ id, text }) => rows.find((row) => row.id === id)?.text !== text)
    .map(({ id }) => id);

  const problems = [
    repeated.length > 0 &&
      `these ids repeat: ${[...new Set(repeated)].join(", ")}`,
    blank.length > 0 && `these rows lack an id or a text: ${blank.join(", ")}`,
    changed.length > 0 &&
      `these rows the requester handed over are missing or reworded, so restore them from ` +
        `${path.join(taskDirectory, SEEDED_LEDGER_FILE)}: ${changed.join(", ")}`,
  ].filter(Boolean);

  return problems.length > 0
    ? `${file} isn't a usable ledger: ${problems.join("; ")}.`
    : undefined;
};

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isText);

export const planFlaws = (plan: unknown) => {
  if (!isRecord(plan)) {
    return ["it must be a JSON object"];
  }

  const steps = Array.isArray(plan.steps) ? plan.steps : undefined;

  const stepFlaws = (steps ?? []).flatMap((step: unknown, index) => {
    const name = `steps[${index}]`;

    if (!isRecord(step)) {
      return [`${name} must be an object`];
    }

    return [
      !isText(step.title) && `${name}.title must be text`,
      !isText(step.description) && `${name}.description must be text`,
      !(isTextList(step.acceptance) && step.acceptance.length > 0) &&
        `${name}.acceptance must list at least one result a test or a command can show`,
    ].filter((flaw): flaw is string => flaw !== false);
  });

  return [
    !isText(plan.summary) && "summary must be text",
    (steps === undefined || steps.length === 0) &&
      "steps must list at least one step",
    ...stepFlaws,
    !isTextList(plan.openQuestions) &&
      "openQuestions must be a list of questions, empty when there are none",
  ].filter((flaw): flaw is string => flaw !== false);
};

/**
 * Finds what keeps a JSON value from being the verdicts on a task's acceptance rows: one entry
 * per row of the ledger and no others, each saying whether the row is met and why.
 *
 * @param acceptance The parsed acceptance file.
 * @param rows The ledger's rows, or undefined when the task directory holds no ledger.
 * @return Each thing that is wrong, none when every row has its verdict.
 */
export const acceptanceFlaws = (
  acceptance: unknown,
  rows: LedgerRow[] | undefined,
) => {
  const entries =
    isRecord(acceptance) && Array.isArray(acceptance.rows)
      ? acceptance.rows
      : undefined;

  if (entries === undefined) {
    return ["it must be a JSON object with a rows list"];
  }

  const malformed = entries.some(
    (entry: unknown) =>
      !isRecord(entry) ||
      !isText(entry.id) ||
      typeof entry.met !== "boolean" ||
      !isText(entry.reason),
  );

  if (malformed) {
    return ["every entry needs an id, met as true or false, and a reason"];
  }

  const judged = entries.map(({ id }: { id: string }) => id);
  const known = (rows ?? []).map(({ id }) => id);
  const missing = known.filter((id) => !judged.includes(id));
  const unknown = judged.filter((id) => !known.includes(id));
  const repeated = judged.filter((id, index) => judged.indexOf(id) !== index);

  return [
    missing.length > 0 && `these rows have no verdict: ${missing.join(", ")}`,
    unknown.length > 0 &&
      `these ids aren't rows of the ledger: ${[...new Set(unknown)].join(", ")}`,
    repeated.length > 0 &&
      `these rows are judged twice: ${[...new Set(repeated)].join(", ")}`,
  ].filter((flaw): flaw is string => flaw !== false);
};

const isManifestEntry = (entry: unknown): entry is ManifestEntry =>
  isRecord(entry) &&
  isText(entry.id) &&
  isText(entry.branch) &&
  isText(entry.base) &&
  isText(entry.title) &&
  isText(entry.descriptionPath) &&
  Array.isArray(entry.rows) &&
  entry.rows.every((id) => typeof id === "string");

const repeatedIn = (values: string[]) => [
  ...new Set(values.filter((value, index) => values.indexOf(value) !== index)),
];

const listIds = (entries: ManifestEntry[]) =>
  entries.map(({ id }) => id).join(", ");

/**
 * Finds what keeps a JSON value from being the manifest of the pull requests a task opens: each
 * entry on a branch of the agent's own named for its id, based on the task's base or an earlier
 * entry, with its description written, and every acceptance row covered by exactly one entry.
 *
 * @param manifest The parsed manifest.
 * @param rules The branch prefix, the descriptions' directory and how many entries it may hold.
 * @param rows The ledger's rows.
 * @param branches The checkout's local branches.
 * @return Each thing that is wrong, none when the manifest is usable.
 */
export const manifestFlaws = (
  manifest: unknown,
  { branchPrefix, descriptionsDirectory, maxPullRequests }: ManifestRules,
  rows: LedgerRow[],
  branches: string[],
) => {
  const entries =
    isRecord(manifest) && Array.isArray(manifest.pullRequests)
      ? manifest.pullRequests
      : [];

  if (entries.length === 0) {
    return [
      "it must be a JSON object with a pullRequests list of at least one entry",
    ];
  }

  if (!entries.every(isManifestEntry)) {
    return [
      "every entry needs an id, a branch, a base, a title, a descriptionPath and a rows list of row ids",
    ];
  }

  const ids = entries.map(({ id }) => id);
  const covered = entries.flatMap((entry) => entry.rows);
  const known = rows.map(({ id }) => id);

  const badIds = entries.filter(({ id }) => !MANIFEST_ID_PATTERN.test(id));

  const misnamed = entries.filter(
    ({ id, branch }) => branch !== `${branchPrefix}${id}`,
  );

  const unmade = entries.filter(
    ({ id, branch }) =>
      branch === `${branchPrefix}${id}` && !branches.includes(branch),
  );

  const misplaced = entries.filter(
    ({ base }, index) =>
      base !== MANIFEST_BASE && !ids.slice(0, index).includes(base),
  );

  const undescribed = entries.filter(
    ({ descriptionPath }) =>
      path.dirname(descriptionPath) !== descriptionsDirectory ||
      !existsSync(descriptionPath),
  );

  const uncovered = known.filter((id) => !covered.includes(id));
  const unknown = [...new Set(covered.filter((id) => !known.includes(id)))];

  return [
    entries.length > maxPullRequests &&
      `it lists ${entries.length} pull requests, and this task may open at most ${maxPullRequests}`,
    repeatedIn(ids).length > 0 &&
      `these ids repeat: ${repeatedIn(ids).join(", ")}`,
    badIds.length > 0 &&
      `these ids aren't lowercase letters, digits and dashes of at most 30 characters: ${listIds(badIds)}`,
    misnamed.length > 0 &&
      `these entries' branches aren't ${branchPrefix}<id>: ${listIds(misnamed)}`,
    unmade.length > 0 &&
      `these entries' branches don't exist: ${listIds(unmade)}`,
    misplaced.length > 0 &&
      `these entries' base is neither "${MANIFEST_BASE}" nor the id of an entry listed before them: ${listIds(misplaced)}`,
    undescribed.length > 0 &&
      `these entries' descriptionPath isn't a file written in ${descriptionsDirectory}: ${listIds(undescribed)}`,
    uncovered.length > 0 &&
      `these acceptance rows belong to no entry: ${uncovered.join(", ")}`,
    unknown.length > 0 &&
      `these rows aren't rows of the ledger: ${unknown.join(", ")}`,
    repeatedIn(covered).length > 0 &&
      `these rows belong to more than one entry: ${repeatedIn(covered).join(", ")}`,
  ].filter((flaw): flaw is string => flaw !== false);
};

export const manifestProblem = (
  rules: ManifestRules,
  taskDirectory: string,
  branches: string[],
) => {
  let manifest: unknown;

  try {
    manifest = JSON.parse(readFileSync(rules.file, "utf8"));
  } catch (error) {
    return `${rules.file} isn't valid JSON (${error instanceof Error ? error.message : String(error)}). Rewrite it.`;
  }

  const flaws = manifestFlaws(
    manifest,
    rules,
    readRows(path.join(taskDirectory, LEDGER_FILE)) ?? [],
    branches,
  );

  const example = MANIFEST_EXAMPLE.replaceAll(
    "<prefix>",
    rules.branchPrefix,
  ).replaceAll("<directory>", rules.descriptionsDirectory);

  return flaws.length > 0
    ? `${rules.file} isn't a usable manifest yet: ${flaws.join("; ")}. Write it as JSON like ${example}.`
    : undefined;
};

const shapeProblem = (
  output: string,
  shape: OutputShape,
  taskDirectory: string,
) => {
  const text = readFileSync(output, "utf8");

  switch (shape) {
    case "text":
      return text.trim() === ""
        ? `${output} is empty. Write it as your instructions describe before you finish.`
        : undefined;

    case "plan": {
      const flaws = planFlaws(JSON.parse(text));

      return flaws.length > 0
        ? `${output} isn't a plan yet: ${flaws.join("; ")}. Write it as JSON like ${PLAN_EXAMPLE}.`
        : undefined;
    }

    case "acceptance": {
      const flaws = acceptanceFlaws(
        JSON.parse(text),
        readRows(path.join(taskDirectory, LEDGER_FILE)),
      );

      return flaws.length > 0
        ? `${output} doesn't judge the rows of ${path.join(taskDirectory, LEDGER_FILE)} yet: ${flaws.join("; ")}. Write it as JSON like ${ACCEPTANCE_EXAMPLE}.`
        : undefined;
    }

    default: {
      const unknown: never = shape;

      return unknown;
    }
  }
};

export const outputsProblem = (
  outputs: string[],
  shapes: Record<string, OutputShape> = {},
  taskDirectory = "",
) => {
  for (const output of outputs) {
    if (!existsSync(output)) {
      return `${output} is missing. Write it as your instructions describe before you finish.`;
    }

    if (output.endsWith(".json")) {
      try {
        JSON.parse(readFileSync(output, "utf8"));
      } catch (error) {
        return `${output} isn't valid JSON (${error instanceof Error ? error.message : String(error)}). Rewrite it.`;
      }
    }

    const shape = shapes[output];
    const problem = shape && shapeProblem(output, shape, taskDirectory);

    if (problem) {
      return problem;
    }
  }

  return undefined;
};

export const editsRepository = (
  cwd: string,
  { path: target }: Record<string, unknown>,
) =>
  typeof target === "string" &&
  !path.relative(cwd, path.resolve(cwd, target)).startsWith("..");

const readChangeText = (file: string) => {
  try {
    const json: unknown = JSON.parse(readFileSync(file, "utf8"));

    return isRecord(json) && typeof json.text === "string"
      ? json.text
      : undefined;
  } catch {
    return undefined;
  }
};

export const takeChanges = (changesDirectory: string) => {
  const pending = path.join(changesDirectory, PENDING_CHANGES);
  const delivered = path.join(changesDirectory, DELIVERED_CHANGES);

  if (!existsSync(pending)) return [];

  const names = readdirSync(pending)
    .filter((name) => name.endsWith(".json"))
    .toSorted();

  if (names.length === 0) return [];

  mkdirSync(delivered, { recursive: true });

  return names.flatMap((name) => {
    const text = readChangeText(path.join(pending, name));

    renameSync(path.join(pending, name), path.join(delivered, name));

    return text === undefined ? [] : [text];
  });
};

export const constructChangeEntry = (
  text: string,
  ledger: boolean,
): CustomMessageEntry => {
  const guidance = [
    "Their newest instruction wins over anything earlier it contradicts.",
    ...(ledger
      ? [
          'Add each new requirement it brings as an acceptance row with `dev ledger add "<row>"`. When it ' +
            "contradicts a row the ledger already holds, ask the requester which one stands rather than " +
            "dropping the row.",
        ]
      : []),
    "Then go on from where you are, since the checkout holds your work so far.",
  ];

  return {
    type: "custom_message",
    customType: CHANGE_MESSAGE_TYPE,
    content: `The requester changed the task while you were working. Their message:\n\n${text}\n\n${guidance.join(" ")}`,
    display: true,
  };
};

const closesFence = (line: string, fence: string) => {
  const marker = line.match(CLOSING_FENCE_PATTERN)?.[1];

  return (
    marker !== undefined &&
    marker[0] === fence[0] &&
    marker.length >= fence.length
  );
};

export const codeOf = (markdown: string) => {
  const code: string[] = [];
  let fence: string | undefined;

  for (const line of markdown.split("\n")) {
    if (fence !== undefined) {
      if (closesFence(line, fence)) {
        fence = undefined;
      } else {
        code.push(line);
      }

      continue;
    }

    fence = line.match(FENCE_PATTERN)?.[1];

    if (fence === undefined) {
      code.push(
        ...[...line.matchAll(CODE_SPAN_PATTERN)].map(
          ([, , span]) => span ?? "",
        ),
      );
    }
  }

  return code;
};

export const devInvocations = (markdown: string) =>
  codeOf(markdown)
    .map((code) => code.trim().replace(SHELL_PROMPT_PATTERN, ""))
    .filter((code) => {
      const [program, subcommand = ""] = code.split(/\s+/);

      return program === "dev" && DEV_SUBCOMMANDS.includes(subcommand);
    });

export const tracksOwnDev = (stagedFiles: string) =>
  stagedFiles.split("\n").some((line) => {
    const [entry = "", file = ""] = line.split("\t");
    const [mode = ""] = entry.split(" ");

    return OWN_DEV_PATHS.includes(file) && EXECUTABLE_MODES.includes(mode);
  });

const listFiles = (target: string) => {
  try {
    if (statSync(target).isFile()) return [target];

    return readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(target, entry.name))
      .toSorted();
  } catch {
    return [];
  }
};

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

export const rerunCommands = (taskDirectory: string) => {
  const checks = readJson(path.join(taskDirectory, CHECKS_FILE));
  const prove = readJson(path.join(taskDirectory, PROVE_FILE));

  const results =
    isRecord(checks) && Array.isArray(checks.results) ? checks.results : [];

  const reruns = [...results, prove].map((record: unknown) =>
    isRecord(record) ? record.rerun : undefined,
  );

  return [...new Set(reruns.filter(isText))];
};

export const descriptionProblem = (
  descriptions: string[],
  taskDirectory: string,
) => {
  const cited = descriptions.flatMap(listFiles).flatMap((file) => {
    const invocations = devInvocations(readFileSync(file, "utf8"));

    return invocations.length > 0
      ? [`- ${file}: ${invocations.map((code) => `\`${code}\``).join(", ")}`]
      : [];
  });

  if (cited.length === 0) return undefined;

  const commands = rerunCommands(taskDirectory);

  const replacements =
    commands.length > 0
      ? "The commands `dev` ran, as a reviewer would run them from the repository's root, were:\n" +
        commands.map((command) => `  ${command}`).join("\n")
      : "`dev` recorded no command it ran, so cite the repository's own commands you ran.";

  return (
    "the pull request description cites `dev`, a tool of this sandbox that reviewers don't have:\n" +
    `${cited.join("\n")}\n\n` +
    "Under Testing, list each command as a reviewer would run it from the repository's root, followed by " +
    `what it showed, without naming \`dev\` or the task directory. ${replacements}\n\n` +
    "A finish is refused for this only once."
  );
};
