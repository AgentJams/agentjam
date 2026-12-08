import { z } from "zod";
import type { CredentialSource } from "../connections.js";
import { AgentJamError } from "../errors.js";
import type { SourceEvent } from "../events.js";
import {
  fitLargestFields,
  maxEventKeyLength,
  maxEventKeys,
} from "../events.js";
import { constructEventSchema, jsonObjectSchema } from "../inputs.js";
import { truncateSummary } from "../polling.js";
import type { IncomingTask } from "../tasks/incoming.js";
import type {
  JsonObject,
  JsonSchema,
  JsonTrigger,
  TriggerSchedule,
} from "../types.js";
import {
  constructGitHubError,
  fetchGitHub,
  getRepository,
  githubApi,
  repositoryProperty,
} from "./githubApi.js";

type GitHubEventScope = "repository" | "account" | "global";

type Refetch = {
  /** Where GitHub answers with the field, given the payload it was left out of. */
  path: (payload: JsonObject) => string | undefined;
  /** The field of GitHub's answer that holds it. */
  pick: string;
};

type GitHubEventSpec = {
  description: string;
  /** What the event's keys are scoped to. Defaults to the repository it happened in. */
  scope?: GitHubEventScope;
  /** The event's actions, or `custom` when the sender names them. Left out for events without actions. */
  actions?: readonly string[] | "custom";
  /** The fields of an oversized payload that GitHub answers with somewhere other than their own `url`. */
  refetch?: Record<string, Refetch>;
};

type EventScope =
  { kind: "repository" | "account"; id: number } | { kind: "global" };

const readObject = (value: unknown): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;

const readText = (object: JsonObject | undefined, key: string) => {
  const value = object?.[key];

  return typeof value === "string" ? value : undefined;
};

const readNumber = (object: JsonObject | undefined, key: string) => {
  const value = object?.[key];

  return typeof value === "number" ? value : undefined;
};

const constructComparePath = (payload: JsonObject) => {
  const repository = readText(readObject(payload.repository), "full_name");
  const before = readText(payload, "before");
  const after = readText(payload, "after");
  if (!repository || !before || !after) return undefined;

  return `/repos/${repository}/compare/${before}...${after}`;
};

const githubEvents = {
  commit_comment: {
    description: "A commit or diff is commented on in a GitHub repository",
    actions: ["created"],
  },
  create: { description: "A branch or tag is created in a GitHub repository" },
  delete: { description: "A branch or tag is deleted in a GitHub repository" },
  fork: { description: "A GitHub repository is forked" },
  gollum: {
    description: "A wiki page of a GitHub repository is created or updated",
  },
  installation_target: {
    description: "The account a GitHub App is installed on is renamed",
    scope: "account",
    actions: ["renamed"],
  },
  issue_comment: {
    description:
      "A comment on an issue or pull request in a GitHub repository is created, edited, deleted, pinned, or unpinned",
    actions: ["created", "deleted", "edited", "pinned", "unpinned"],
  },
  issue_dependencies: {
    description:
      "An issue's dependency, such as blocked by or blocking, is added or removed in a GitHub repository",
    actions: [
      "blocked_by_added",
      "blocked_by_removed",
      "blocking_added",
      "blocking_removed",
    ],
  },
  issue_relates_to: {
    description:
      "A related issue is added to or removed from an issue in a GitHub repository",
    actions: ["relates_to_added", "relates_to_removed"],
  },
  issues: {
    description:
      "An issue in a GitHub repository is opened, edited, closed, assigned, labeled, or otherwise changed",
    actions: [
      "assigned",
      "closed",
      "deleted",
      "demilestoned",
      "edited",
      "field_added",
      "field_removed",
      "labeled",
      "locked",
      "milestoned",
      "opened",
      "pinned",
      "reopened",
      "status_changed",
      "transferred",
      "typed",
      "unassigned",
      "unlabeled",
      "unlocked",
      "unpinned",
      "untyped",
    ],
  },
  label: {
    description:
      "A label of a GitHub repository is created, edited, deleted, archived, or unarchived",
    actions: ["archived", "created", "deleted", "edited", "unarchived"],
  },
  merge_group: {
    description:
      "A pull request joins a GitHub repository's merge queue, which requests its checks, or its merge group is destroyed",
    actions: ["checks_requested", "destroyed"],
  },
  meta: {
    description:
      "The webhook of the agent's GitHub App or repository is deleted",
    scope: "global",
    actions: ["deleted"],
  },
  milestone: {
    description:
      "A milestone of a GitHub repository is created, opened, closed, edited, or deleted",
    actions: ["closed", "created", "deleted", "edited", "opened"],
  },
  public: { description: "A GitHub repository changes from private to public" },
  pull_request: {
    description:
      "A pull request in a GitHub repository is opened, edited, closed, synchronized, labeled, or otherwise changed",
    actions: [
      "assigned",
      "auto_merge_disabled",
      "auto_merge_enabled",
      "closed",
      "converted_to_draft",
      "demilestoned",
      "dequeued",
      "edited",
      "enqueued",
      "labeled",
      "locked",
      "milestoned",
      "opened",
      "ready_for_review",
      "reopened",
      "review_request_removed",
      "review_requested",
      "stacked",
      "synchronize",
      "unassigned",
      "unlabeled",
      "unlocked",
    ],
  },
  pull_request_review: {
    description:
      "A pull request review is submitted, edited, or dismissed in a GitHub repository",
    actions: ["dismissed", "edited", "submitted"],
  },
  pull_request_review_comment: {
    description:
      "A comment on a pull request's diff is created, edited, or deleted in a GitHub repository",
    actions: ["created", "deleted", "edited"],
  },
  pull_request_review_thread: {
    description:
      "A pull request review thread is resolved or unresolved in a GitHub repository",
    actions: ["resolved", "unresolved"],
  },
  push: {
    description: "Commits or tags are pushed to a GitHub repository",
    refetch: { commits: { path: constructComparePath, pick: "commits" } },
  },
  release: {
    description:
      "A release of a GitHub repository is created, edited, published, unpublished, or deleted",
    actions: [
      "created",
      "deleted",
      "edited",
      "prereleased",
      "published",
      "released",
      "unpublished",
    ],
  },
  repository: {
    description:
      "A GitHub repository is created, deleted, archived, unarchived, publicized, privatized, edited, renamed, or transferred",
    actions: [
      "archived",
      "created",
      "deleted",
      "edited",
      "privatized",
      "publicized",
      "renamed",
      "transferred",
      "unarchived",
    ],
  },
  repository_dispatch: {
    description: "A repository dispatch is sent to a GitHub repository",
    actions: "custom",
  },
  security_advisory: {
    description:
      "A GitHub-reviewed global security advisory is published, updated, or withdrawn",
    scope: "global",
    actions: ["published", "updated", "withdrawn"],
  },
  star: {
    description: "A GitHub repository is starred or unstarred",
    actions: ["created", "deleted"],
  },
  sub_issues: {
    description:
      "A sub-issue or parent issue is added or removed in a GitHub repository",
    actions: [
      "parent_issue_added",
      "parent_issue_removed",
      "sub_issue_added",
      "sub_issue_removed",
    ],
  },
  watch: {
    description: "Someone stars a GitHub repository",
    actions: ["started"],
  },
  workflow_dispatch: {
    description:
      "A GitHub Actions workflow is run manually in a GitHub repository",
  },
  workflow_job: {
    description:
      "A GitHub Actions workflow job is queued, waiting, in progress, or completed in a GitHub repository",
    actions: ["completed", "in_progress", "queued", "waiting"],
  },
  workflow_run: {
    description:
      "A GitHub Actions workflow run is requested, in progress, or completed in a GitHub repository",
    actions: ["completed", "in_progress", "requested"],
  },
} as const satisfies Record<string, GitHubEventSpec>;

/** The name of a GitHub webhook event that `githubTriggers()` has a trigger for, such as `issue_comment`. */
export type GitHubEventName = keyof typeof githubEvents;

/** A GitHub webhook event, as the `task.event.data` of a run of one of the event triggers `githubTriggers()` returns. */
export type GitHubEventData<Payload extends object = JsonObject> = {
  /** The webhook event's name, such as `issue_comment`. */
  event: GitHubEventName;
  /** What happened, such as `created`, for events that have actions. */
  action: string | null;
  /** The delivery's `X-GitHub-Delivery` id, which GitHub keeps when it redelivers. */
  deliveryId: string;
  /** The repository the event happened in, as `owner/name`. */
  repository: string | null;
  repositoryId: number | null;
  /** The login of the user whose action caused the event. */
  sender: string | null;
  /** GitHub's webhook payload, without the fields `omitted` names. */
  payload: Payload;
  /** The fields left out of a payload over 64 KB, each with the API URL it's fetched again from, or null if GitHub has none. */
  omitted?: Record<string, string | null>;
};

const eventNames = Object.keys(githubEvents) as GitHubEventName[];

/** @internal Checks the data of a GitHub event trigger's event. */
export const githubEventSchema = z.object({
  event: z.enum(eventNames),
  action: z.string().nullable(),
  deliveryId: z.string(),
  repository: z.string().nullable(),
  repositoryId: z.number().nullable(),
  sender: z.string().nullable(),
  payload: jsonObjectSchema,
  omitted: z.record(z.string(), z.string().nullable()).exactOptional(),
});

const accountProperty: JsonSchema = {
  type: "string",
  pattern: "^[A-Za-z0-9-]{1,39}$",
  description:
    "The login of the GitHub user or organization the app is installed on",
};

const scopeConfigs: Record<
  GitHubEventScope,
  { properties: Record<string, JsonSchema>; required?: string[] }
> = {
  repository: {
    properties: { repository: repositoryProperty },
    required: ["repository"],
  },
  account: { properties: { account: accountProperty }, required: ["account"] },
  global: { properties: {} },
};

const goneStatuses = new Set([404, 410]);

const isGitHubEventName = (name: string): name is GitHubEventName =>
  Object.hasOwn(githubEvents, name);

const findSpec = (name: GitHubEventName): GitHubEventSpec => githubEvents[name];

const isGitHubApiUrl = (url: string) =>
  URL.canParse(url) && new URL(url).origin === githubApi;

const constructScopePrefix = (scope: EventScope) => {
  switch (scope.kind) {
    case "repository":
      return `github:${scope.id}`;

    case "account":
      return `github:account:${scope.id}`;

    case "global":
      return "github";

    default: {
      const unknown: never = scope;
      throw new AgentJamError(
        `Unknown GitHub event scope: ${JSON.stringify(unknown)}`,
      );
    }
  }
};

const constructEventKey = (
  name: GitHubEventName,
  scope: EventScope,
  action?: string,
) =>
  `${constructScopePrefix(scope)}:${name}${action === undefined ? "" : `.${action}`}`;

const constructActionsProperty = (
  actions: readonly string[] | "custom",
): JsonSchema => ({
  type: "array",
  items:
    actions === "custom"
      ? { type: "string", minLength: 1, maxLength: 100 }
      : { type: "string", enum: [...actions] },
  minItems: 1,
  maxItems: maxEventKeys,
  uniqueItems: true,
  description:
    actions === "custom"
      ? "The event types of the dispatches to run on. Leave it out to run on every dispatch"
      : "The actions to run on. Leave it out to run on every action",
});

const constructEventConfig = ({
  scope = "repository",
  actions,
}: GitHubEventSpec): JsonSchema => {
  const { properties, required } = scopeConfigs[scope];

  return {
    type: "object",
    properties: {
      ...properties,
      ...(actions && { actions: constructActionsProperty(actions) }),
    },
    ...(required && { required }),
  };
};

const getAccountId = async (token: string, account: string) => {
  const path = `/users/${encodeURIComponent(account)}`;
  const response = await fetchGitHub(token, path);
  if (goneStatuses.has(response.status)) {
    throw new AgentJamError(
      `GitHub has no account named ${account}, so it can't be watched`,
    );
  }

  if (!response.ok) throw await constructGitHubError(response, path);

  const { id } = (await response.json()) as { id: number };

  return id;
};

const resolveScheduleScope = async (
  scope: GitHubEventScope,
  { config }: TriggerSchedule,
  readToken: () => Promise<string>,
): Promise<EventScope> => {
  switch (scope) {
    case "repository": {
      const { id } = await getRepository(
        await readToken(),
        String(config.repository),
      );

      return { kind: "repository", id };
    }

    case "account": {
      const id = await getAccountId(await readToken(), String(config.account));

      return { kind: "account", id };
    }

    case "global":
      return { kind: "global" };

    default: {
      const unknown: never = scope;
      throw new AgentJamError(`Unknown GitHub event scope: ${String(unknown)}`);
    }
  }
};

const constructEventTrigger = (
  name: GitHubEventName,
  connection: CredentialSource,
): JsonTrigger<JsonObject, GitHubEventData> => {
  const spec = findSpec(name);

  return {
    description: spec.description,
    event: constructEventSchema<GitHubEventData>(githubEventSchema),
    config: constructEventConfig(spec),
    onScheduleActive: async (schedule, { credentials }) => {
      const scope = await resolveScheduleScope(
        spec.scope ?? "repository",
        schedule,
        () => credentials(connection),
      );

      const actions = schedule.config.actions as string[] | undefined;
      const eventKeys =
        actions === undefined
          ? [constructEventKey(name, scope)]
          : actions.map((action) => constructEventKey(name, scope, action));

      return { eventKeys };
    },
  };
};

/** @internal One trigger per GitHub webhook event, named after it. */
export const constructEventTriggers = (connection: CredentialSource) =>
  Object.fromEntries(
    eventNames.map((name) => [name, constructEventTrigger(name, connection)]),
  ) as Record<GitHubEventName, JsonTrigger<JsonObject, GitHubEventData>>;

const readDeliveryScope = (
  scope: GitHubEventScope,
  payload: JsonObject,
): EventScope | undefined => {
  if (scope === "global") return { kind: "global" };

  const id = readNumber(readObject(payload[scope]), "id");

  return id === undefined ? undefined : { kind: scope, id };
};

const readSubject = (payload: JsonObject) => {
  const item = readObject(payload.pull_request) ?? readObject(payload.issue);
  if (item) return `#${String(item.number)} ${String(item.title)}`;

  return (
    readText(readObject(payload.release), "tag_name") ??
    readText(readObject(payload.workflow_run), "name") ??
    readText(readObject(payload.workflow_job), "name") ??
    readText(readObject(payload.security_advisory), "summary") ??
    readText(payload, "ref")
  );
};

const summarizeEvent = ({
  event,
  action,
  repository,
  sender,
  payload,
}: GitHubEventData) => {
  const subject = readSubject(payload);
  const parts = [
    event,
    action && ` ${action}`,
    repository && ` in ${repository}`,
    sender && ` by ${sender}`,
    subject && `: ${subject}`,
  ];

  return truncateSummary(parts.filter(Boolean).join(""));
};

const findRefetchUrl = (
  spec: GitHubEventSpec,
  field: string,
  payload: JsonObject,
) => {
  const url = readText(readObject(payload[field]), "url");
  if (url !== undefined && isGitHubApiUrl(url)) return url;

  const path = spec.refetch?.[field]?.path(payload);

  return path === undefined ? null : new URL(path, githubApi).href;
};

/** Leaves the largest fields out of a payload too large for an event's data, until the data fits. */
const fitEventData = (data: GitHubEventData, spec: GitHubEventSpec) =>
  fitLargestFields(data.payload, (payload, omitted): GitHubEventData => ({
    ...data,
    payload,
    ...(omitted.length > 0 && {
      omitted: Object.fromEntries(
        omitted.map((field) => [
          field,
          findRefetchUrl(spec, field, data.payload),
        ]),
      ),
    }),
  }));

/** @internal Reads a delivery of the webhook event `name` under the keys its trigger subscribes schedules to. */
export const readEventDelivery = (
  name: string,
  deliveryId: string,
  payload: JsonObject,
): SourceEvent[] => {
  if (!isGitHubEventName(name)) return [];

  const spec = findSpec(name);
  const scope = readDeliveryScope(spec.scope ?? "repository", payload);
  if (!scope) return [];

  const action = readText(payload, "action") ?? null;
  const repository = readObject(payload.repository);
  const data: GitHubEventData = {
    event: name,
    action,
    deliveryId,
    repository: readText(repository, "full_name") ?? null,
    repositoryId: readNumber(repository, "id") ?? null,
    sender: readText(readObject(payload.sender), "login") ?? null,
    payload,
  };

  const eventKeys = [
    constructEventKey(name, scope),
    ...(action === null ? [] : [constructEventKey(name, scope, action)]),
  ].filter((key) => key.length <= maxEventKeyLength);

  return [
    {
      type: "event",
      eventKeys,
      event: {
        id: `github:delivery:${deliveryId}`,
        summary: summarizeEvent(data),
        data: fitEventData(data, spec),
      },
    },
  ];
};

const isGitHubEventData = (
  data: JsonObject | undefined,
): data is GitHubEventData =>
  typeof data?.event === "string" &&
  isGitHubEventName(data.event) &&
  typeof data.deliveryId === "string" &&
  readObject(data.payload) !== undefined;

const isRefetchable = (
  entry: [string, string | null],
): entry is [string, string] => entry[1] !== null;

/** Fetches a field left out of a payload, or resolves to undefined once GitHub no longer has it. */
const fetchOmitted = async (token: string, url: string, pick?: string) => {
  const response = await fetchGitHub(token, url);
  if (goneStatuses.has(response.status)) return undefined;
  if (!response.ok) throw await constructGitHubError(response, url);

  const body: unknown = await response.json();

  return pick === undefined ? body : readObject(body)?.[pick];
};

/**
 * Reads the GitHub webhook event that started a run of one of `githubTriggers()`' event triggers. When its payload
 * was too large to carry whole, it fetches the fields left out with the schedule's token through `connection`.
 *
 * @param task The run, as `onTask` receives it.
 * @param connection The skill's GitHub connection.
 * @returns The event, with every field GitHub still has back in its `payload`.
 * @throws {AgentJamError} If the run didn't start on a GitHub webhook event, or GitHub refused a request.
 */
export const readGitHubEvent = async <Payload extends object = JsonObject>(
  task: Pick<IncomingTask, "event" | "credentials">,
  connection: CredentialSource,
): Promise<GitHubEventData<Payload>> => {
  const data = task.event?.data;
  if (!isGitHubEventData(data)) {
    throw new AgentJamError("The task's event isn't a GitHub webhook event");
  }

  const { omitted: left = {}, ...event } = data;
  const omitted = Object.entries(left);
  const refetchable = omitted.filter(isRefetchable);
  if (refetchable.length === 0) return data as GitHubEventData<Payload>;

  const foreign = refetchable.find(([, url]) => !isGitHubApiUrl(url));
  if (foreign) {
    throw new AgentJamError(`Refusing to send a GitHub token to ${foreign[1]}`);
  }

  const token = await task.credentials(connection);
  const { refetch } = findSpec(data.event);
  const restored = await Promise.all(
    refetchable.map(async ([field, url]) => ({
      field,
      value: await fetchOmitted(token, url, refetch?.[field]?.pick),
    })),
  );

  const found = restored.filter(({ value }) => value !== undefined);
  const missing = omitted.filter(([field]) =>
    found.every((entry) => entry.field !== field),
  );

  const payload = {
    ...data.payload,
    ...Object.fromEntries(found.map(({ field, value }) => [field, value])),
  };

  return {
    ...event,
    payload,
    ...(missing.length > 0 && { omitted: Object.fromEntries(missing) }),
  } as GitHubEventData<Payload>;
};
