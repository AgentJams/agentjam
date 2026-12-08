import { AgentJamError } from "../errors.js";
import { resolveChainPrincipal } from "../principals.js";
import type {
  RecappedArtifactRef,
  RecurEnvelope,
  TaskRecapRef,
  TaskRef,
  TextRef,
} from "../protocol.js";
import type {
  HistoryPage,
  HistoryQuery,
  PastTask,
  RecapOmission,
  TaskStatus,
} from "../types.js";
import type { Stamped } from "./sessions.js";

type Proposed = Extract<Stamped, { type: "task.propose" }>;

type Delivered = Extract<Stamped, { type: "task.artifact" }>;

type Updated = Extract<Stamped, { type: "task.update" }>;

/**
 * A one-off task or schedule run the relay routed, with each of its artifacts by id in the order they started, and the
 * latest text of each of its updates by key in the order the keys first appeared.
 */
type RecordedTask = {
  executor: string;
  principal: string;
  scheduleId?: string;
  run?: number;
  recap: TaskRecapRef;
  artifacts: Map<string, RecappedArtifactRef>;
  updates: Map<string, string>;
};

const maxRecappedUpdates = 20;
const maxRecappedArtifacts = 20;
const maxInlineText = 20_000;
const maxInlineRecap = 100_000;
const textPreviewLength = 2_000;
const defaultPageSize = 20;
const maxPageSize = 100;

const keyOf = (requester: string, id: string) => `${requester}/${id}`;

const isEnded = (status: TaskStatus) =>
  status === "completed" || status === "failed" || status === "canceled";

/** Lists the latest artifact under each key and every unkeyed one, newest first, as recaps do. */
const listLatest = (artifacts: Iterable<RecappedArtifactRef>) => {
  const all = [...artifacts];

  return all
    .filter(
      (artifact, index) =>
        artifact.key === undefined ||
        !all.slice(index + 1).some(({ key }) => key === artifact.key),
    )
    .toReversed();
};

/**
 * Keeps each text artifact whole while it fits its own cap and what's left of the recap's, in order, and previews the
 * rest by their first characters, setting `truncated` on any cut short, as recaps do.
 */
const inlineTexts = (artifacts: RecappedArtifactRef[]) => {
  let remaining = maxInlineRecap;

  return artifacts.map((artifact): RecappedArtifactRef => {
    if (artifact.text === undefined) return artifact;

    const codePoints = Array.from(artifact.text);
    const length = codePoints.length;
    const isWhole = length <= maxInlineText && length <= remaining;

    if (isWhole) {
      remaining -= length;

      return { ...artifact, length };
    }

    if (length <= textPreviewLength) return { ...artifact, length };

    return {
      ...artifact,
      text: codePoints.slice(0, textPreviewLength).join(""),
      length,
      truncated: true,
    };
  });
};

/** Lists how many revisions of each artifact in `latest` a recap leaves out: its earlier ones, or all past the cap. */
const listOmittedRevisions = (
  artifacts: RecappedArtifactRef[],
  latest: RecappedArtifactRef[],
) =>
  latest.flatMap(({ key, name }, index): RecapOmission[] => {
    const revisions =
      key === undefined
        ? 1
        : artifacts.filter((artifact) => artifact.key === key).length;
    const count = index < maxRecappedArtifacts ? revisions - 1 : revisions;

    if (count === 0) return [];

    return [
      { kind: "artifact", ...(name === undefined ? {} : { name }), count },
    ];
  });

/** Whether `task` is in the history of `anchor`: an earlier run of its schedule, or an earlier one-off of its skill for the same human. */
const isInHistoryOf = (anchor: RecordedTask, task: RecordedTask) => {
  if (!isEnded(task.recap.status)) return false;
  if (anchor.scheduleId !== undefined) {
    return (
      task.scheduleId === anchor.scheduleId &&
      task.recap.requester === anchor.recap.requester
    );
  }

  return (
    task.scheduleId === undefined &&
    task.executor === anchor.executor &&
    task.recap.skill === anchor.recap.skill &&
    task.principal === anchor.principal
  );
};

const constructPastTask = ({
  recap,
  run,
  artifacts,
}: RecordedTask): PastTask => ({
  requester: recap.requester,
  id: recap.taskId,
  ...(run === undefined ? {} : { run }),
  ...(recap.skill === undefined ? {} : { skill: recap.skill }),
  status: recap.status,
  hasResult: artifacts.size > 0,
  createdAt: new Date(recap.createdAt),
  ...(recap.endedAt === undefined ? {} : { endedAt: new Date(recap.endedAt) }),
});

/**
 * Reads where a page of history starts from the cursor of the page before it.
 *
 * @throws {AgentJamError} If the cursor or page size is invalid.
 */
const readPageStart = ({ cursor, limit = defaultPageSize }: HistoryQuery) => {
  if (!Number.isInteger(limit) || limit < 1 || limit > maxPageSize) {
    throw new AgentJamError(
      `A history page holds 1 to ${maxPageSize} tasks, not ${limit}`,
    );
  }

  const start = cursor === undefined ? 0 : Number(cursor);
  if (!Number.isInteger(start) || start < 0) {
    throw new AgentJamError(`Unknown history cursor "${cursor}"`);
  }

  return start;
};

/**
 * Records the one-off tasks and schedule runs a relay routes, so it can recap an ended one for the follow-ups that
 * name it, and list and recall them as task history.
 */
export class TaskHistory {
  private readonly tasks = new Map<string, RecordedTask>();

  /** Recaps the ended task a proposal follows up on, when its requester proposed it to the same executor. */
  public recapFollowed({ from, to, follows }: Proposed) {
    const task =
      follows === undefined ? undefined : this.tasks.get(keyOf(from, follows));
    if (task?.executor !== to || !isEnded(task.recap.status)) return undefined;

    return this.recap(task);
  }

  /** Starts recording a one-off task once it's proposed, along with where it stands in its follow-up chain. */
  public propose(proposal: Proposed, previous: TaskRecapRef | undefined) {
    if (proposal.cron || proposal.trigger || proposal.prepare) return;

    const { id, from, to, principal, text, skill, input, attachments } =
      proposal;
    const recap: TaskRecapRef = {
      taskId: id,
      requester: from,
      text,
      ...(skill === undefined ? {} : { skill }),
      ...(input === undefined ? {} : { input }),
      ...(attachments === undefined ? {} : { attachments }),
      status: "proposed",
      updates: [],
      artifacts: [],
      history: [],
      ...(previous && {
        followUp: {
          previous: previous.taskId,
          root: previous.followUp?.root ?? previous.taskId,
          round: (previous.followUp?.round ?? 0) + 1,
        },
      }),
      createdAt: new Date().toISOString(),
    };

    this.tasks.set(keyOf(from, id), {
      executor: to,
      principal: resolveChainPrincipal(principal, from),
      recap,
      artifacts: new Map(),
      updates: new Map(),
    });
  }

  /** Starts recording a schedule's run once the relay starts it. */
  public recur(run: RecurEnvelope) {
    const { from, to, principal, scheduleId, taskId, text, skill, input } = run;
    if (this.tasks.has(keyOf(from, taskId))) return;

    this.tasks.set(keyOf(from, taskId), {
      executor: to,
      principal: resolveChainPrincipal(principal, from),
      scheduleId,
      run: run.run,
      recap: {
        taskId,
        requester: from,
        text,
        ...(skill === undefined ? {} : { skill }),
        ...(input === undefined ? {} : { input }),
        ...(run.attachments === undefined
          ? {}
          : { attachments: run.attachments }),
        status: "working",
        updates: [],
        artifacts: [],
        history: [],
        createdAt: new Date().toISOString(),
      },
      artifacts: new Map(),
      updates: new Map(),
    });
  }

  /**
   * Lists a page of the ended tasks in the history of the task `anchor` that `executor` ran, newest first.
   *
   * @throws {AgentJamError} If `executor` didn't run `anchor`, or `query` is invalid.
   */
  public listPage(
    executor: string,
    anchor: TaskRef,
    query: HistoryQuery,
  ): HistoryPage {
    const start = readPageStart(query);
    const end = start + (query.limit ?? defaultPageSize);
    const current = this.findExecuted(executor, anchor);
    const all = [...this.tasks.values()];
    const earlier = all
      .slice(0, all.indexOf(current))
      .filter((task) => isInHistoryOf(current, task))
      .toReversed();

    return {
      tasks: earlier.slice(start, end).map(constructPastTask),
      ...(end < earlier.length ? { next: String(end) } : {}),
    };
  }

  /**
   * Recaps a task `executor` ran.
   *
   * @throws {AgentJamError} If `executor` didn't run the task.
   */
  public recall(executor: string, task: TaskRef) {
    return this.recap(this.findExecuted(executor, task));
  }

  /**
   * Reads a text artifact of a task `agent` is a party to whole.
   *
   * @throws {AgentJamError} If `agent` isn't a party to the task, or the task delivered no such text.
   */
  public readText(agent: string, { requester, taskId, artifactId }: TextRef) {
    const task = this.tasks.get(keyOf(requester, taskId));
    const isParty = agent === requester || agent === task?.executor;
    const text = task?.artifacts.get(artifactId)?.text;

    if (!isParty || text === undefined) {
      throw new AgentJamError(
        `Task "${taskId}" of "${requester}" has no text artifact ${artifactId} that "${agent}" can read`,
      );
    }

    return text;
  }

  public start(requester: string, id: string) {
    const task = this.tasks.get(keyOf(requester, id));
    if (task) task.recap.status = "working";
  }

  /** Records an update, replacing the text of an earlier one with its key. */
  public update({ to, taskId, id, key = id, text, group }: Updated) {
    this.tasks
      .get(keyOf(to, taskId))
      ?.updates.set(key, group === undefined ? text : `${group}: ${text}`);
  }

  /** Records a chunk of an artifact, joining a text artifact's chunks and keeping a file's link once it's whole. */
  public deliver({
    to,
    taskId,
    artifactId,
    kind,
    chunk,
    name,
    mimeType,
    key,
    url,
    size,
  }: Delivered) {
    const task = this.tasks.get(keyOf(to, taskId));
    if (!task) return;

    const recorded = task.artifacts.get(artifactId) ?? { artifactId, kind };
    task.artifacts.set(artifactId, {
      ...recorded,
      ...(name === undefined ? {} : { name }),
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(key === undefined ? {} : { key }),
      ...(url === undefined ? {} : { url }),
      ...(size === undefined ? {} : { size }),
      ...(kind === "text" && { text: (recorded.text ?? "") + chunk }),
    });
  }

  public end(
    requester: string,
    id: string,
    status: TaskStatus,
    error?: string,
  ) {
    const task = this.tasks.get(keyOf(requester, id));
    if (!task || isEnded(task.recap.status)) return;

    task.recap.status = status;
    task.recap.endedAt = new Date().toISOString();
    if (error !== undefined) task.recap.error = error;
  }

  /** Forgets a proposal its executor turned down, which never became a task. */
  public forget(requester: string, id: string) {
    const task = this.tasks.get(keyOf(requester, id));
    if (task?.recap.status === "proposed")
      this.tasks.delete(keyOf(requester, id));
  }

  private findExecuted(executor: string, { requester, taskId }: TaskRef) {
    const task = this.tasks.get(keyOf(requester, taskId));
    if (task?.executor === executor) return task;

    throw new AgentJamError(
      `"${executor}" didn't run task "${taskId}" for "${requester}"`,
    );
  }

  private recap({
    recap,
    artifacts,
    updates: texts,
  }: RecordedTask): TaskRecapRef {
    const all = [...artifacts.values()];
    const latest = listLatest(all);
    const updates = [...texts.values()].slice(-maxRecappedUpdates);
    const droppedUpdates = texts.size - updates.length;
    const omittedUpdates: RecapOmission[] =
      droppedUpdates === 0 ? [] : [{ kind: "update", count: droppedUpdates }];

    return {
      ...recap,
      updates,
      artifacts: inlineTexts(latest.slice(0, maxRecappedArtifacts)),
      omitted: [...listOmittedRevisions(all, latest), ...omittedUpdates],
    };
  }
}
