import {
  ACCEPTANCE_FILE,
  LEDGER_FILE,
  requirementsSchema,
  type Acceptance,
  type Requirements,
} from "@agentjam/lib-harness";
import { stubSandbox } from "@agentjam/lib-testing";
import {
  artifact,
  type Artifact,
  type Attachment,
  type CredentialSource,
  type IncomingTask,
  type SkillConnection,
  type SkillSubscription,
  type Trigger,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { MockLanguageModelV4 } from "ai/test";
import { readFileSync } from "node:fs";
import { vi } from "vitest";
import { z } from "zod";
import {
  EXPLORE_REPOSITORY_SKILL_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
  INVESTIGATE_SKILL_NAME,
  MONITOR_REVIEWS_SKILL_NAME,
  PLAN_CHANGE_SKILL_NAME,
  PULL_REQUEST_URL_PATTERN,
  REVIEW_FEEDBACK_TRIGGER_NAME,
  REVIEW_PULL_REQUEST_SKILL_NAME,
  REVIEW_SUBSCRIPTION_DAYS,
} from "../src/coder/constants.js";
import type { ChangePlan, Investigation } from "../src/coder/types.js";
import type { DuplicateCheck } from "../src/incidents/types.js";
import { EVIDENCE_ARCHIVE_NAME } from "../src/investigation/constants.js";
import type { Hypothesis } from "../src/investigation/types.js";
import { WORKSPACE_LAYOUT } from "../src/sandbox/constants.js";
import type { ProviderFetch } from "../src/telemetry/types.js";

const USAGE = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 100, text: 100, reasoning: 0 },
};

const FINISH_REASON = { unified: "stop", raw: undefined } as const;

const NO_DUPLICATE: DuplicateCheck = {
  duplicateOf: null,
  reason: "No listed incident matches.",
};

export const createMockModel = (
  answer: () => unknown = (): DuplicateCheck => NO_DUPLICATE,
) =>
  new MockLanguageModelV4({
    modelId: "gpt-6-luna",
    doGenerate: async () => ({
      content: [{ type: "text", text: JSON.stringify(answer()) }],
      finishReason: FINISH_REASON,
      usage: USAGE,
      warnings: [],
    }),
  });

export type ModelCall = Parameters<MockLanguageModelV4["doGenerate"]>[0];

export type ModelStep = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

export const textStep = (text: string): ModelStep => ({
  content: [{ type: "text", text }],
  finishReason: FINISH_REASON,
  usage: USAGE,
  warnings: [],
});

export const toolCallStep = (toolName: string, input: object): ModelStep => ({
  content: [
    {
      type: "tool-call",
      toolCallId: `${toolName}-call`,
      toolName,
      input: JSON.stringify(input),
    },
  ],
  finishReason: { unified: "tool-calls", raw: undefined },
  usage: USAGE,
  warnings: [],
});

export const scriptedModel = (steps: ModelStep[]) =>
  new MockLanguageModelV4({ modelId: "gpt-6-luna", doGenerate: steps });

export const promptText = ({ prompt }: ModelCall) => JSON.stringify(prompt);

export const EVIDENCE_ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

export const EVIDENCE_SUMMARY =
  "Errors began at 05:21, three minutes after checkout@4.2.1 was deployed.";

export const EVIDENCE_QUERY = "obs correlate --onset 2026-11-18T05:21:00Z";

export const EVIDENCE_QUERY_OUTPUT =
  "checkout@4.2.1 was deployed 3m before the onset";

export const SUPPORTED_HYPOTHESIS: Hypothesis = {
  id: "h1",
  statement: "The errors follow the release checkout@4.2.1.",
  status: "supported",
  query: EVIDENCE_QUERY,
  result: "The release went out three minutes before the first error.",
};

export const isBlindReview = (call: ModelCall) =>
  (call.tools ?? []).length === 0 &&
  promptText(call).includes("without having seen it");

export const reviewStep = (
  verdicts: Record<string, string | undefined>,
): ModelStep =>
  textStep(
    JSON.stringify({
      rows: Object.entries(verdicts).map(([id, note]) => ({
        id,
        seen: "The output names the release and the onset.",
        pass: note === undefined,
        note: note ?? "",
      })),
      remarks: [],
    }),
  );

export const investigatorModel = (pulls: ModelStep[]) => {
  const steps = [
    ...pulls,
    toolCallStep("write", {
      path: "evidence/hypotheses.json",
      content: JSON.stringify({ hypotheses: [SUPPORTED_HYPOTHESIS] }),
    }),
    toolCallStep("finish", {
      summary: EVIDENCE_SUMMARY,
      rootCause: SUPPORTED_HYPOTHESIS.id,
    }),
  ];

  let taken = 0;

  return new MockLanguageModelV4({
    modelId: "gpt-6-luna",
    doGenerate: async (call) => {
      if (isBlindReview(call)) {
        return reviewStep({ [SUPPORTED_HYPOTHESIS.id]: undefined });
      }

      return (call.tools ?? []).length === 0
        ? textStep(JSON.stringify(NO_DUPLICATE))
        : (steps[taken++] ?? textStep("The investigation is handed in."));
    },
  });
};

export const stubEvidenceSandbox = () => {
  // WARNING: the test must set `E2B_API_KEY`, without which the factory skips the investigation and
  // never opens this sandbox.
  const sandbox = stubSandbox();

  sandbox.on(/^obs correlate/, () => ({ output: EVIDENCE_QUERY_OUTPUT }));

  sandbox.on(/python -m zipfile/, () => {
    sandbox.files.set(
      `${WORKSPACE_LAYOUT.project}/${EVIDENCE_ARCHIVE_NAME}`,
      EVIDENCE_ZIP,
    );
  });

  return sandbox;
};

export const attachedFile = (text: string, name: string) =>
  ({
    id: name,
    type: "file",
    name,
    stream: () => new Blob([text]).stream(),
  }) as Attachment;

export const sentEvidence = async ({ attachments }: IncomingTask) => {
  const archive = attachments.find(
    ({ name }) => name === EVIDENCE_ARCHIVE_NAME,
  );

  return archive?.bytes();
};

export const artifactText = (artifacts: Artifact[], name: string) => {
  const found = artifacts.find(
    (delivered) => delivered.type === "text" && delivered.name === name,
  );

  if (found?.type !== "text") {
    throw new Error(`Expected a text artifact named ${name}`);
  }

  return found.text;
};

export interface StubbedRequest {
  method: string;
  url: URL;
  body: unknown;
}

export interface SubscriptionRequest {
  webhook_subscription: {
    description: string;
    delivery_method: { custom_headers: { name: string; value: string }[] };
  };
}

export type StubbedResponse = unknown;

/**
 * Answers `fetch` with canned JSON responses, keyed by method and URL path, such as `POST /repos/a/b/issues`.
 * A response can be a function of the request's JSON body and URL, for endpoints such as GraphQL's that answer
 * many requests. Data URLs, which MemoryRelay links attachments as, still load.
 *
 * @param responses The JSON body of each method and path the service should answer, or how to build it.
 * @return Every request made, in order, which grows as requests arrive.
 */
export const stubFetch = (responses: Record<string, StubbedResponse>) => {
  const requested: StubbedRequest[] = [];
  const realFetch = globalThis.fetch;

  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";

      if (url.protocol === "data:") {
        return realFetch(input, init);
      }

      const body: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

      const response = responses[`${method} ${url.pathname}`];

      const answer =
        typeof response === "function" ? response(body, url) : response;

      requested.push({ method, url, body });

      return answer === undefined
        ? new Response("Not Found", { status: 404 })
        : Response.json(answer);
    },
  );

  return requested;
};

export const createAccount = (
  provider: string,
  authorizeUrl?: string,
): CredentialSource => ({
  provider,
  scopes: [],
  authorize: vi.fn<CredentialSource["authorize"]>(async () => authorizeUrl),
  token: async () => `${provider}-token`,
  release: async () => {},
  watch: () => () => {},
});

export interface FakeCoderOptions {
  investigation: Investigation;
  pullRequestReport: string | ((task: IncomingTask) => string);
  pullRequestFailure:
    string | undefined | ((task: IncomingTask) => string | undefined);
  beforePullRequest: (task: IncomingTask) => Promise<void>;
  plan: ChangePlan | ((task: IncomingTask) => ChangePlan);
  planFailure: (task: IncomingTask) => string | undefined;
  answer: string;
  /** How a review judges the rows of the `ledger.json` it was sent, or undefined to deliver no `acceptance.json`. */
  acceptance: (
    rows: Requirements["rows"],
    task: IncomingTask,
  ) => Acceptance | undefined;
  reviewFailure: (task: IncomingTask) => string | undefined;
}

export const INVESTIGATION_MARKDOWN =
  "## Root cause\n\nThe coupon total skips rounding.";

export const PULL_REQUEST_REPORT =
  "Opened https://github.com/acme/shop/pull/8\n\nRounded the coupon total.";

export const PLAN_MARKDOWN =
  "## Plan\n\nWishlists follow the cart's model and routes.";

export const ANSWER_MARKDOWN = "Coupons are applied in src/checkout/coupon.ts.";

export const REVIEW_MARKDOWN = "The stack does what the request asks.";

export const CHANGE_PLAN: ChangePlan = {
  summary: "Adds wishlists a shopper saves products to.",
  steps: [
    {
      title: "Add the wishlist model",
      description: "Add a Wishlist model with its migration.",
      acceptance: [
        "A wishlist belongs to one shopper",
        "The migration creates the wishlists table",
      ],
    },
    {
      title: "Add the wishlist API",
      description: "Add routes to list, add to and remove from a wishlist.",
      acceptance: ["POST /wishlist adds a product to the shopper's wishlist"],
    },
  ],
  openQuestions: ["Whether a shopper can have more than one wishlist"],
};

export const sentLedger = async ({ attachments }: IncomingTask) => {
  const ledger = attachments.find(({ name }) => name === LEDGER_FILE);

  return ledger === undefined
    ? undefined
    : requirementsSchema.parse(JSON.parse(await ledger.text())).rows;
};

export const REAL_BUG: Investigation = {
  realBug: true,
  rootCause: "applyCoupon() subtracts before rounding the total.",
  confidence: "medium",
  suggestedFix: "Round the total before subtracting the coupon.",
  files: ["src/checkout/coupon.ts"],
};

/**
 * Builds a fake coder agent's skills and task handler, following the coder agent's contract. Investigate
 * delivers `investigation.json` under the `investigation` key plus `investigation.md` under
 * `investigation-report`, Implement Change delivers `pull-request.md` under `pull-request` and takes
 * `continueFrom` and `monitorCi`, Plan Change delivers `plan.md` and `plan.json`, Explore Repository
 * delivers `answer.md`, Review Pull Request delivers its review and, when a `ledger.json` is attached,
 * `acceptance.json`, and Monitor Pull Request Reviews takes schedules on `review_feedback`, which a
 * one-off Implement Change that links a pull request subscribes its requester to. Each
 * skill's input refuses what the coder agent's refuses, and every task keeps the attachments it was sent.
 *
 * @param account The coder agent's GitHub App connection.
 * @return The coder agent's skills to `create()` it with, a mock `onTask` recording every coder task,
 * and the review watches its subscriptions started.
 */
export const createFakeCoder = (account: SkillConnection) => {
  const options: FakeCoderOptions = {
    investigation: REAL_BUG,
    pullRequestReport: PULL_REQUEST_REPORT,
    pullRequestFailure: undefined,
    beforePullRequest: async () => {},
    plan: CHANGE_PLAN,
    planFailure: () => undefined,
    answer: ANSWER_MARKDOWN,
    acceptance: (rows) => ({
      rows: rows.map(({ id }) => ({
        id,
        met: true,
        reason: "A test covers it.",
      })),
    }),
    reviewFailure: () => undefined,
  };

  const onScheduleActive = vi.fn(async (_schedule: TriggerSchedule) => {});

  const planChange = (task: IncomingTask) => {
    const failure = options.planFailure(task);

    if (failure !== undefined) {
      throw new Error(failure);
    }

    const plan =
      typeof options.plan === "function" ? options.plan(task) : options.plan;

    return [
      artifact(PLAN_MARKDOWN, { name: "plan.md", mimeType: "text/markdown" }),
      artifact(JSON.stringify(plan), {
        name: "plan.json",
        mimeType: "application/json",
      }),
    ];
  };

  const reviewPullRequest = async (task: IncomingTask) => {
    const failure = options.reviewFailure(task);

    if (failure !== undefined) {
      throw new Error(failure);
    }

    const rows = await sentLedger(task);
    const acceptance = rows && options.acceptance(rows, task);

    return [
      artifact(REVIEW_MARKDOWN, {
        name: "review.md",
        mimeType: "text/markdown",
        key: "review",
      }),
      ...(acceptance === undefined
        ? []
        : [
            artifact(JSON.stringify(acceptance), {
              name: ACCEPTANCE_FILE,
              mimeType: "application/json",
            }),
          ]),
    ];
  };

  const watched = new Set<string>();

  const subscribeToReviews = (task: IncomingTask, report: string) => {
    const [url, number] = PULL_REQUEST_URL_PATTERN.exec(report) ?? [];
    const watch = `${task.from}:${url}`;

    if (
      task.scheduleId !== undefined ||
      number === undefined ||
      watched.has(watch)
    ) {
      return;
    }

    watched.add(watch);

    const { repository, model, monitorCi } = z
      .object({
        repository: z.string(),
        model: z.string().optional(),
        monitorCi: z.boolean().optional(),
      })
      .parse(task.input);

    task.subscribe({
      repository,
      pullRequest: Number(number),
      model,
      monitorCi,
    });
  };

  const onTask = vi.fn(async (task: IncomingTask) => {
    if (task.skill === INVESTIGATE_SKILL_NAME) {
      return [
        artifact(JSON.stringify(options.investigation), {
          name: "investigation.json",
          mimeType: "application/json",
          key: "investigation",
        }),
        artifact(INVESTIGATION_MARKDOWN, {
          name: "investigation.md",
          mimeType: "text/markdown",
          key: "investigation-report",
        }),
      ];
    }

    if (task.skill === PLAN_CHANGE_SKILL_NAME) {
      return planChange(task);
    }

    if (task.skill === EXPLORE_REPOSITORY_SKILL_NAME) {
      return artifact(options.answer, {
        name: "answer.md",
        mimeType: "text/markdown",
      });
    }

    if (task.skill === REVIEW_PULL_REQUEST_SKILL_NAME) {
      return reviewPullRequest(task);
    }

    await options.beforePullRequest(task);

    const failure =
      typeof options.pullRequestFailure === "function"
        ? options.pullRequestFailure(task)
        : options.pullRequestFailure;

    if (failure !== undefined) {
      throw new Error(failure);
    }

    const report =
      typeof options.pullRequestReport === "function"
        ? options.pullRequestReport(task)
        : options.pullRequestReport;

    subscribeToReviews(task, report);

    return artifact(report, {
      name: "pull-request.md",
      mimeType: "text/markdown",
      key: "pull-request",
    });
  });

  // INVARIANT: Investigate, Plan Change and Explore Repository share one input.
  const readInput = z
    .object({
      repository: z.string(),
      baseBranch: z.string().optional(),
      pullRequest: z.number().optional(),
      model: z.string().optional(),
    })
    .refine(
      ({ baseBranch, pullRequest }) =>
        baseBranch === undefined || pullRequest === undefined,
    );

  const skills = [
    {
      name: INVESTIGATE_SKILL_NAME,
      description: "Investigates a repository",
      connections: [account],
      input: readInput,
    },
    {
      name: PLAN_CHANGE_SKILL_NAME,
      description: "Plans a change in a repository",
      connections: [account],
      input: readInput,
    },
    {
      name: EXPLORE_REPOSITORY_SKILL_NAME,
      description: "Answers a question about a repository",
      connections: [account],
      input: readInput,
    },
    {
      name: REVIEW_PULL_REQUEST_SKILL_NAME,
      description: "Reviews a pull request",
      connections: [account],
      input: z.object({
        repository: z.string().optional(),
        pullRequest: z.number().optional(),
        model: z.string().optional(),
      }),
    },
    {
      name: MONITOR_REVIEWS_SKILL_NAME,
      description: "Addresses a pull request's review feedback",
      connections: [account],
      input: z
        .object({
          model: z.string().optional(),
          monitorCi: z.boolean().optional(),
        })
        .prefault({}),
      triggers: {
        [REVIEW_FEEDBACK_TRIGGER_NAME]: {
          description: "Fires on each round of review feedback",
          config: z.toJSONSchema(
            z.object({
              repository: z.string(),
              pullRequest: z.number(),
              model: z.string().optional(),
              monitorCi: z.boolean().optional(),
            }),
          ),
          onScheduleActive,
        } satisfies Trigger,
      },
    },
    {
      name: IMPLEMENT_CHANGE_SKILL_NAME,
      description: "Opens a pull request",
      connections: [account],
      subscribes: {
        skill: MONITOR_REVIEWS_SKILL_NAME,
        trigger: REVIEW_FEEDBACK_TRIGGER_NAME,
        expiresAfter: { count: REVIEW_SUBSCRIPTION_DAYS, unit: "day" },
        optional: true,
      } satisfies SkillSubscription,
      input: z
        .object({
          repository: z.string(),
          baseBranch: z.string().optional(),
          stackOn: z.number().optional(),
          pullRequest: z.number().optional(),
          model: z.string().optional(),
          monitorCi: z.boolean().optional(),
          continueFrom: z.string().optional(),
          draft: z.boolean().optional(),
          labels: z.array(z.string()).optional(),
          linkIssue: z
            .object({
              url: z.url({ protocol: /^https?$/ }),
              closes: z.boolean(),
            })
            .optional(),
        })
        .refine(
          ({ baseBranch, stackOn, pullRequest }) =>
            [baseBranch, stackOn, pullRequest].filter(
              (value) => value !== undefined,
            ).length <= 1,
        )
        .refine(
          ({ pullRequest, draft, linkIssue }) =>
            pullRequest === undefined || (!draft && linkIssue === undefined),
        ),
    },
  ];

  const tasksFor = (skill: string) =>
    onTask.mock.calls
      .map(([task]) => task)
      .filter((task) => task.skill === skill);

  return {
    skills,
    onTask,
    options,
    investigations: () => tasksFor(INVESTIGATE_SKILL_NAME),
    pullRequests: () => tasksFor(IMPLEMENT_CHANGE_SKILL_NAME),
    plans: () => tasksFor(PLAN_CHANGE_SKILL_NAME),
    explorations: () => tasksFor(EXPLORE_REPOSITORY_SKILL_NAME),
    reviews: () => tasksFor(REVIEW_PULL_REQUEST_SKILL_NAME),
    reviewMonitors: () =>
      onScheduleActive.mock.calls.map(([schedule]) => schedule),
  };
};

export interface FixtureRoute {
  method: string;
  path: string;
  status?: number;
  body: unknown;
  matches?: (request: RecordedRequest) => boolean;
}

export interface RecordedRequest {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
}

export const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"),
  );

/**
 * Creates a fetch answering each request with the first route matching its method, path and
 * `matches` predicate, and recording every request it receives. A route's body is sent as JSON,
 * unless it's a string, which is sent as it is, or null, which sends none.
 *
 * @param routes The answers to give, by method and path.
 * @return The fetch, and the requests it received in order.
 */
export const fakeFetch = (routes: FixtureRoute[]) => {
  const requests: RecordedRequest[] = [];

  const fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    const recorded: RecordedRequest = {
      method: request.method,
      url,
      headers: request.headers,
      body: await request.text(),
    };

    requests.push(recorded);

    const route = routes.find(
      ({ method, path, matches = () => true }) =>
        method === request.method && path === url.pathname && matches(recorded),
    );

    if (route === undefined) {
      return new Response(`No fixture for ${request.method} ${url.pathname}`, {
        status: 404,
      });
    }

    const status = route.status ?? 200;

    if (route.body === null || typeof route.body === "string") {
      return new Response(route.body, { status });
    }

    return Response.json(route.body, { status });
  });

  return { fetch: fetch as ProviderFetch, requests };
};

export const withHeader =
  (name: string, value: string) =>
  ({ headers }: RecordedRequest) =>
    headers.get(name) === value;

export const withSearchParam =
  (name: string, value: string | null) =>
  ({ url }: RecordedRequest) =>
    url.searchParams.get(name) === value;

export const onlyRequest = (requests: RecordedRequest[]) => {
  const [request, ...rest] = requests;

  if (request === undefined || rest.length > 0) {
    throw new Error(`Expected one request, got ${requests.length}`);
  }

  return request;
};
