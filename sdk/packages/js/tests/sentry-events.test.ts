import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CredentialSource,
  IncomingTask,
  JsonObject,
  OutgoingTask,
  SourceRequest,
  TriggerContext,
  TriggerSchedule,
} from "../src/index.js";
import { AgentJamError, MemoryRelay } from "../src/index.js";
import type { SentryEventData } from "../src/platforms/sentry.js";
import { sentryTriggers, sentryWebhooks } from "../src/platforms/sentry.js";
import { drain, expectEventsParsed, launch, sleep } from "./helpers.js";

const secret = "client-secret";

const integration = "fixer-app";

const installation = "inst-1";

const maxDataBytes = 64 * 1024;

const sentryAccount: CredentialSource = {
  provider: "sentry",
  scopes: ["event:read", "project:read", "org:read"],
  authorize: async () => undefined,
  token: async () => "sntrys_token",
  account: async () => undefined,
  release: async () => {},
  watch: () => () => {},
};

const contextOf = (): TriggerContext => ({
  fire: async () => {},
  credentials: (async (connection: CredentialSource) =>
    connection.token({
      requester: "alice",
      id: "s1",
    })) as TriggerContext["credentials"],
  account: async () => undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
});

const installations = [
  { app: { uuid: "app-0", slug: "other-app" }, uuid: "inst-0" },
  {
    app: { uuid: "app-1", slug: integration },
    organization: { slug: "acme" },
    uuid: installation,
    status: "installed",
  },
];

/** Sentry's API for the acme organization, which installed the integration and has a shop project. */
const fakeSentry = () => {
  const requests: URL[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url);

    switch (url.pathname) {
      case "/api/0/organizations/acme/sentry-app-installations/":
        return Response.json(installations);

      case "/api/0/projects/acme/shop/":
        return Response.json({ id: "4501", slug: "shop" });

      default:
        return new Response("Not Found", { status: 404 });
    }
  });

  return { requests, fetch };
};

const scheduleOf = (
  trigger: string,
  config: Record<string, unknown>,
): TriggerSchedule => ({
  id: "s1",
  from: "alice",
  principal: "guest:alice",
  text: "Triage Sentry",
  skill: "triage",
  trigger,
  config,
});

const activate = async (
  trigger: keyof ReturnType<typeof sentryTriggers>,
  config: Record<string, unknown>,
  triggers = sentryTriggers(sentryAccount, { integration }),
) => {
  const activation = await triggers[trigger].onScheduleActive(
    scheduleOf(trigger, config),
    contextOf(),
  );

  return activation?.eventKeys;
};

const issuePayload = (overrides: JsonObject = {}) => ({
  action: "created",
  installation: { uuid: installation },
  data: {
    issue: {
      id: "1234",
      shortId: "SHOP-1A",
      title: "TypeError: cart is undefined",
      project: { id: "4501", slug: "shop" },
    },
  },
  actor: { type: "application", id: "sentry", name: "Sentry" },
  ...overrides,
});

const errorPayload = (error: JsonObject = {}) => ({
  action: "created",
  installation: { uuid: installation },
  data: {
    error: {
      event_id: "e1",
      title: "ReferenceError: cart is not defined",
      project: 4501,
      ...error,
    },
  },
  actor: { type: "application", id: "sentry", name: "Sentry" },
});

const metricAlertPayload = () => ({
  action: "critical",
  installation: { uuid: installation },
  data: {
    description_title: "Critical: Too many errors",
    metric_alert: {
      id: "4",
      alert_rule: {
        id: "7",
        name: "Too many errors",
        projects: ["shop", "api"],
      },
    },
  },
  actor: { type: "application", id: "sentry", name: "Sentry" },
});

const commentPayload = () => ({
  action: "updated",
  installation: { uuid: installation },
  data: {
    comment: "Looking into it",
    project_slug: "shop",
    comment_id: 99,
    issue_id: 1234,
  },
  actor: { type: "user", id: 1, name: "carol" },
});

const computeBytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value));

/** Signs a webhook request about `resource` as Sentry would. */
const delivered = (
  resource: string,
  payload: JsonObject,
  requestId: string | null = "r1",
): { headers: Record<string, string>; body: string } => {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", secret).update(body).digest("hex");

  return {
    headers: {
      "content-type": "application/json",
      "sentry-hook-resource": resource,
      "sentry-hook-signature": signature,
      ...(requestId !== null && { "request-id": requestId }),
    },
    body,
  };
};

const withoutHeader = (
  request: ReturnType<typeof delivered>,
  name: string,
) => ({
  ...request,
  headers: Object.fromEntries(
    Object.entries(request.headers).filter(([header]) => header !== name),
  ),
});

const readEvents = async (request: SourceRequest) => {
  const { events } = await sentryWebhooks({ secret }).receive(request);

  return events;
};

const webhookTriggers = sentryTriggers(sentryAccount, { integration });

let sentry: ReturnType<typeof fakeSentry>;

beforeEach(() => {
  sentry = fakeSentry();
  vi.stubGlobal("fetch", sentry.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sentryTriggers' webhook triggers", () => {
  it("offers a trigger per webhook resource alongside error_reported", () => {
    const triggers = sentryTriggers(sentryAccount, { integration });

    expect(Object.keys(triggers).toSorted()).toEqual([
      "comment",
      "error",
      "error_reported",
      "event_alert",
      "issue",
      "metric_alert",
    ]);
    expect(triggers.issue.config).toEqual({
      type: "object",
      properties: {
        region: expect.objectContaining({ enum: ["us", "de"] }),
        organization: expect.objectContaining({ type: "string" }),
        project: expect.objectContaining({ type: "string" }),
        actions: expect.objectContaining({
          items: {
            type: "string",
            enum: ["created", "resolved", "assigned", "archived", "unresolved"],
          },
        }),
      },
      required: ["organization"],
    });
  });

  it("subscribes a schedule under the integration's installation in its organization", async () => {
    const keys = await activate("issue", { organization: "acme" });

    expect(keys).toEqual(["sentry:inst-1:issue"]);
    expect(sentry.requests.map(String)).toEqual([
      "https://us.sentry.io/api/0/organizations/acme/sentry-app-installations/",
    ]);
  });

  it("narrows a schedule to its actions and its project, by the reference each resource carries", async () => {
    const issueKeys = await activate("issue", {
      organization: "acme",
      project: "shop",
      actions: ["created", "resolved"],
    });
    const errorKeys = await activate("error", {
      organization: "acme",
      project: "shop",
    });

    expect(issueKeys).toEqual([
      "sentry:inst-1:issue.created:shop",
      "sentry:inst-1:issue.resolved:shop",
    ]);
    expect(errorKeys).toEqual(["sentry:inst-1:error:4501"]);
  });

  it("asks the organization's region", async () => {
    await activate("comment", { region: "de", organization: "acme" });

    expect(sentry.requests.map(({ host }) => host)).toEqual(["de.sentry.io"]);
  });

  it("refuses a schedule whose organization hasn't installed the integration", async () => {
    await expect(
      activate(
        "issue",
        { organization: "acme" },
        sentryTriggers(sentryAccount, { integration: "missing-app" }),
      ),
    ).rejects.toThrow(
      new AgentJamError(
        "The Sentry integration missing-app isn't installed in acme, so install it at https://sentry.io/sentry-apps/missing-app/external-install/",
      ),
    );
  });

  it("refuses a schedule when the triggers weren't given the integration", async () => {
    await expect(
      activate(
        "issue",
        { organization: "acme" },
        sentryTriggers(sentryAccount),
      ),
    ).rejects.toThrow(
      new AgentJamError(
        "Pass your Sentry integration's slug to sentryTriggers() as `integration` to watch its webhooks",
      ),
    );
  });

  it("reports what Sentry answered when it refuses a lookup", async () => {
    await expect(
      activate("issue", { organization: "acme", project: "gone" }),
    ).rejects.toThrow(
      new AgentJamError(
        "Sentry answered 404 for /api/0/projects/acme/gone/: Not Found",
      ),
    );
  });
});

describe("sentryWebhooks", () => {
  it("rejects a request without Sentry's signature", async () => {
    const request = delivered("issue", issuePayload());
    const forged = {
      ...request,
      headers: { ...request.headers, "sentry-hook-signature": "0".repeat(64) },
    };
    const unsigned = withoutHeader(request, "sentry-hook-signature");

    for (const forgery of [forged, unsigned]) {
      await expect(
        sentryWebhooks({ secret }).receive(forgery),
      ).resolves.toEqual({
        response: { status: 401, body: "Invalid Sentry signature" },
        events: [],
      });
    }
  });

  it("reads an issue webhook under its resource, action and project", async () => {
    const data: SentryEventData = {
      resource: "issue",
      action: "created",
      requestId: "r1",
      installation,
      actor: "Sentry",
      data: issuePayload().data,
    };

    await expect(
      sentryWebhooks({ secret }).receive(delivered("issue", issuePayload())),
    ).resolves.toEqual({
      response: { status: 200 },
      events: [
        {
          type: "event",
          eventKeys: [
            "sentry:inst-1:issue",
            "sentry:inst-1:issue.created",
            "sentry:inst-1:issue:shop",
            "sentry:inst-1:issue.created:shop",
          ],
          event: {
            id: "sentry:r1",
            summary:
              "Sentry issue created by Sentry: SHOP-1A TypeError: cart is undefined",
            data,
          },
        },
      ],
    });
  });

  it("files an error under its project's id, and a metric alert under each of its projects", async () => {
    const [error] = await readEvents(delivered("error", errorPayload()));
    const [alert] = await readEvents(
      delivered("metric_alert", metricAlertPayload()),
    );

    expect(error).toMatchObject({
      eventKeys: [
        "sentry:inst-1:error",
        "sentry:inst-1:error.created",
        "sentry:inst-1:error:4501",
        "sentry:inst-1:error.created:4501",
      ],
      event: {
        summary:
          "Sentry error created by Sentry: ReferenceError: cart is not defined",
      },
    });
    expect(alert).toMatchObject({
      eventKeys: [
        "sentry:inst-1:metric_alert",
        "sentry:inst-1:metric_alert.critical",
        "sentry:inst-1:metric_alert:shop",
        "sentry:inst-1:metric_alert.critical:shop",
        "sentry:inst-1:metric_alert:api",
        "sentry:inst-1:metric_alert.critical:api",
      ],
      event: {
        summary:
          "Sentry metric_alert critical by Sentry: Critical: Too many errors",
      },
    });
    await expectEventsParsed(webhookTriggers.error, [error!]);
    await expectEventsParsed(webhookTriggers.metric_alert, [alert!]);
  });

  it("summarizes a webhook without an actor or a subject by its resource and action", async () => {
    const payload = issuePayload({
      actor: null,
      data: { issue: { project: { slug: "shop" } } },
    });

    const [issue] = await readEvents(delivered("issue", payload));

    expect(issue).toMatchObject({
      event: { summary: "Sentry issue created", data: { actor: null } },
    });
    await expectEventsParsed(webhookTriggers.issue, [issue!]);
  });

  it("reads a comment's project from its slug and its actor from the user", async () => {
    const [comment] = await readEvents(delivered("comment", commentPayload()));

    expect(comment).toMatchObject({
      eventKeys: [
        "sentry:inst-1:comment",
        "sentry:inst-1:comment.updated",
        "sentry:inst-1:comment:shop",
        "sentry:inst-1:comment.updated:shop",
      ],
      event: {
        summary: "Sentry comment updated by carol: Looking into it",
        data: { resource: "comment", actor: "carol" },
      },
    });
    await expectEventsParsed(webhookTriggers.comment, [comment!]);
  });

  it("leaves the largest fields of an oversized resource out of its data", async () => {
    const breadcrumbs = { values: ["y".repeat(20_000)] };
    const payload = errorPayload({
      exception: { values: ["x".repeat(90_000)] },
      breadcrumbs,
    });

    const [error] = await readEvents(delivered("error", payload));

    const data = error?.type === "event" ? error.event.data : undefined;
    expect(data).toMatchObject({
      omitted: ["exception"],
      data: {
        error: {
          event_id: "e1",
          breadcrumbs,
        },
      },
    });
    expect(computeBytes(data)).toBeLessThanOrEqual(maxDataBytes);
    await expectEventsParsed(webhookTriggers.error, [error!]);
  });

  it.each([
    ["a resource without a trigger", delivered("seer", issuePayload())],
    [
      "a request without a resource",
      withoutHeader(delivered("issue", issuePayload()), "sentry-hook-resource"),
    ],
    ["a request without an id", delivered("issue", issuePayload(), null)],
    [
      "a request without an installation",
      delivered("issue", issuePayload({ installation: null })),
    ],
  ])("reads no events from %s", async (_case, request) => {
    await expect(readEvents(request)).resolves.toEqual([]);
  });
});

describe("a Sentry agent", () => {
  it("runs an issue schedule once per webhook request, even when Sentry retries it", async () => {
    const relay = new MemoryRelay();
    const executed: IncomingTask[] = [];
    const triggers = sentryTriggers(sentryAccount, { integration });
    const triager = await launch({
      name: "triager",
      network: relay,
      skills: [
        {
          name: "triage",
          description: "Triages new Sentry issues",
          triggers: { issue: triggers.issue },
          connections: [sentryAccount],
        },
      ],
      onTask: (task: IncomingTask) => {
        executed.push(task);

        return "Triaged";
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    const schedule = await alice.schedule("triager", "Triage new issues", {
      skill: "triage",
      trigger: {
        name: "issue",
        config: { organization: "acme", actions: ["created"] },
      },
    });

    const runs: OutgoingTask[] = [];
    void drain(schedule.runs(), runs);
    const webhooks = sentryWebhooks({ secret });
    const created = delivered("issue", issuePayload());
    const resolved = delivered(
      "issue",
      issuePayload({ action: "resolved" }),
      "r2",
    );

    await vi.waitFor(async () => {
      await triager.receiveEvents(webhooks, created);
      expect(runs).toHaveLength(1);
    });
    await triager.receiveEvents(webhooks, created);
    await triager.receiveEvents(webhooks, resolved);
    await sleep(20);

    expect(runs.map(({ event }) => event?.id)).toEqual(["sentry:r1"]);
    expect(executed.map(({ event }) => event?.data?.action)).toEqual([
      "created",
    ]);

    await triager.close();
    await alice.close();
  });
});
