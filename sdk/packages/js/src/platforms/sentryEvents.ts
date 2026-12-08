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
import type { JsonObject, JsonTrigger } from "../types.js";
import type { SentryRegion } from "./sentryApi.js";
import {
  organizationProperty,
  regionProperty,
  requestSentry,
  slugPattern,
} from "./sentryApi.js";

type DataReader<Value> = (data: JsonObject) => Value;

type SentryResourceSpec = {
  description: string;
  actions: readonly string[];
  /** Whether the resource's webhooks name their projects by slug or by id. */
  reference: "slug" | "id";
  readProjects: DataReader<string[]>;
  readSubject: DataReader<string | undefined>;
  /** The field of `data` that holds the resource, whose largest fields an oversized webhook leaves out. */
  item?: string;
};

type WebhookConfig = {
  region?: SentryRegion;
  organization: string;
  project?: string;
  actions?: string[];
};

type SentryInstallation = { uuid: string; app: { slug: string } };

type SentryProject = { id: string; slug: string };

const readObject = (value: unknown): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;

const readPath = (value: unknown, path: string[]) =>
  path.reduce<unknown>((current, key) => readObject(current)?.[key], value);

const readText =
  (...path: string[]): DataReader<string | undefined> =>
  (data) => {
    const value = readPath(data, path);

    return typeof value === "string" ? value : undefined;
  };

const isReference = (value: unknown): value is string | number =>
  typeof value === "string" || typeof value === "number";

const readReferences =
  (...path: string[]): DataReader<string[]> =>
  (data) => {
    const value = readPath(data, path);
    const references = Array.isArray(value) ? value : [value];

    return references.filter(isReference).map(String);
  };

const readIssueSubject = (data: JsonObject) => {
  const parts = [
    readText("issue", "shortId")(data),
    readText("issue", "title")(data),
  ];

  return parts.filter(Boolean).join(" ") || undefined;
};

const sentryResources = {
  issue: {
    description:
      "A Sentry issue is created, resolved, assigned, archived, or unresolved",
    actions: ["created", "resolved", "assigned", "archived", "unresolved"],
    reference: "slug",
    readProjects: readReferences("issue", "project", "slug"),
    readSubject: readIssueSubject,
    item: "issue",
  },
  error: {
    description:
      "Sentry receives an error event, in an organization on a Business or Enterprise plan",
    actions: ["created"],
    reference: "id",
    readProjects: readReferences("error", "project"),
    readSubject: readText("error", "title"),
    item: "error",
  },
  comment: {
    description: "A comment on a Sentry issue is created, updated, or deleted",
    actions: ["created", "updated", "deleted"],
    reference: "slug",
    readProjects: readReferences("project_slug"),
    readSubject: readText("comment"),
  },
  event_alert: {
    description: "A Sentry issue alert that notifies the integration fires",
    actions: ["triggered"],
    reference: "id",
    readProjects: readReferences("event", "project"),
    readSubject: readText("triggered_rule"),
    item: "event",
  },
  metric_alert: {
    description:
      "A Sentry metric alert that notifies the integration turns critical or warning, or resolves",
    actions: ["critical", "warning", "resolved"],
    reference: "slug",
    readProjects: readReferences("metric_alert", "alert_rule", "projects"),
    readSubject: readText("description_title"),
    item: "metric_alert",
  },
} as const satisfies Record<string, SentryResourceSpec>;

/** A Sentry webhook resource that `sentryTriggers()` has a trigger for, such as `issue`. */
export type SentryResourceName = keyof typeof sentryResources;

/** A Sentry webhook, as the `task.event.data` of a run of one of the webhook triggers `sentryTriggers()` returns. */
export type SentryEventData = {
  resource: SentryResourceName;
  /** What happened, such as `created`. */
  action: string;
  /** The webhook request's `Request-ID`. */
  requestId: string;
  /** The uuid of the integration's installation in the organization. */
  installation: string;
  /** The name of the user or integration that caused the webhook, or `Sentry` for what Sentry did itself. */
  actor: string | null;
  /** The webhook's `data`, without the fields `omitted` names. */
  data: JsonObject;
  /** The fields of the resource left out of a webhook over 64 KB, largest first. */
  omitted?: string[];
};

const resourceNames = Object.keys(sentryResources) as SentryResourceName[];

/** @internal Checks the data of a Sentry webhook trigger's event. */
export const sentryEventSchema = z.object({
  resource: z.enum(resourceNames),
  action: z.string(),
  requestId: z.string(),
  installation: z.string(),
  actor: z.string().nullable(),
  data: jsonObjectSchema,
  omitted: z.array(z.string()).exactOptional(),
});

const isSentryResourceName = (name: string): name is SentryResourceName =>
  Object.hasOwn(sentryResources, name);

const findSpec = (name: SentryResourceName): SentryResourceSpec =>
  sentryResources[name];

const constructSentryKey = (
  installation: string,
  resource: SentryResourceName,
  action?: string,
  project?: string,
) =>
  `sentry:${installation}:${resource}${action === undefined ? "" : `.${action}`}${project === undefined ? "" : `:${project}`}`;

const findInstallation = async (
  token: string,
  { region = "us", organization }: WebhookConfig,
  integration: string,
) => {
  const installations = await requestSentry<SentryInstallation[]>(
    token,
    region,
    `/api/0/organizations/${encodeURIComponent(organization)}/sentry-app-installations/`,
  );

  const installed = installations.find(({ app }) => app.slug === integration);
  if (!installed) {
    throw new AgentJamError(
      `The Sentry integration ${integration} isn't installed in ${organization}, so install it at https://sentry.io/sentry-apps/${integration}/external-install/`,
    );
  }

  return installed.uuid;
};

const readScheduleProject = async (
  token: string,
  { region = "us", organization, project }: WebhookConfig,
  reference: SentryResourceSpec["reference"],
) => {
  if (project === undefined) return undefined;

  const found = await requestSentry<SentryProject>(
    token,
    region,
    `/api/0/projects/${encodeURIComponent(organization)}/${encodeURIComponent(project)}/`,
  );

  return reference === "id" ? found.id : found.slug;
};

const constructWebhookTrigger = (
  resource: SentryResourceName,
  connection: CredentialSource,
  integration: string | undefined,
): JsonTrigger<JsonObject, SentryEventData> => {
  const spec = findSpec(resource);

  return {
    description: spec.description,
    event: constructEventSchema<SentryEventData>(sentryEventSchema),
    config: {
      type: "object",
      properties: {
        region: regionProperty,
        organization: organizationProperty,
        project: {
          type: "string",
          pattern: slugPattern,
          description:
            "The slug of the Sentry project to watch. Leave it out to watch every project",
        },
        actions: {
          type: "array",
          items: { type: "string", enum: [...spec.actions] },
          minItems: 1,
          uniqueItems: true,
          description:
            "The actions to run on. Leave it out to run on every action",
        },
      },
      required: ["organization"],
    },
    onScheduleActive: async (schedule, { credentials }) => {
      if (integration === undefined) {
        throw new AgentJamError(
          "Pass your Sentry integration's slug to sentryTriggers() as `integration` to watch its webhooks",
        );
      }

      const config = schedule.config as WebhookConfig;
      const token = await credentials(connection);
      const installation = await findInstallation(token, config, integration);
      const project = await readScheduleProject(token, config, spec.reference);
      const actions: (string | undefined)[] = config.actions ?? [undefined];
      const eventKeys = actions.map((action) =>
        constructSentryKey(installation, resource, action, project),
      );

      return { eventKeys };
    },
  };
};

/** @internal One trigger per Sentry webhook resource, named after it. */
export const constructWebhookTriggers = (
  connection: CredentialSource,
  integration: string | undefined,
) =>
  Object.fromEntries(
    resourceNames.map((name) => [
      name,
      constructWebhookTrigger(name, connection, integration),
    ]),
  ) as Record<SentryResourceName, JsonTrigger<JsonObject, SentryEventData>>;

const summarizeEvent = (
  { resource, action, actor }: SentryEventData,
  subject: string | undefined,
) => {
  const parts = [
    `Sentry ${resource} ${action}`,
    actor && ` by ${actor}`,
    subject && `: ${subject}`,
  ];

  return truncateSummary(parts.filter(Boolean).join(""));
};

const recordOmitted = (
  event: SentryEventData,
  omitted: string[],
): SentryEventData => (omitted.length === 0 ? event : { ...event, omitted });

/** Leaves the largest fields of the resource out of a webhook too large for an event's data, until the data fits. */
const fitEventData = (event: SentryEventData, { item }: SentryResourceSpec) => {
  const resource =
    item === undefined ? undefined : readObject(event.data[item]);
  if (item === undefined || !resource) {
    return fitLargestFields(event.data, (data, omitted) =>
      recordOmitted({ ...event, data }, omitted),
    );
  }

  return fitLargestFields(resource, (kept, omitted) =>
    recordOmitted({ ...event, data: { ...event.data, [item]: kept } }, omitted),
  );
};

/** @internal Reads a webhook about `resource` under the keys its trigger subscribes schedules to. */
export const readSentryWebhook = (
  resource: string,
  requestId: string,
  payload: JsonObject,
): SourceEvent[] => {
  if (!isSentryResourceName(resource)) return [];

  const installation = readText("installation", "uuid")(payload);
  const action = readText("action")(payload);
  const data = readObject(payload.data);
  if (!installation || !action || !data) return [];

  const spec = findSpec(resource);
  const event: SentryEventData = {
    resource,
    action,
    requestId,
    installation,
    actor: readText("actor", "name")(payload) ?? null,
    data,
  };

  const projects: (string | undefined)[] = [
    undefined,
    ...spec.readProjects(data),
  ];
  const eventKeys = projects
    .flatMap((project) =>
      [undefined, action].map((each) =>
        constructSentryKey(installation, resource, each, project),
      ),
    )
    .filter((key) => key.length <= maxEventKeyLength)
    .slice(0, maxEventKeys);

  return [
    {
      type: "event",
      eventKeys,
      event: {
        id: `sentry:${requestId}`,
        summary: summarizeEvent(event, spec.readSubject(data)),
        data: fitEventData(event, spec),
      },
    },
  ];
};
