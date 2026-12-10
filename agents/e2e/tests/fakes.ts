import {
  MemoryRelay,
  type Agent,
  type Connection,
  type Envelope,
  type EnvelopeDraft,
  type OutgoingTask,
  type SessionEvents,
  type SessionOptions,
} from "@agentjam/sdk";
import { Experimental_DecisionMockModelV4 } from "ai/test";
import { vi } from "vitest";
import {
  INVESTIGATION_FILE_PATH,
  PULL_REQUEST_BODY_FILE_PATH,
  PULL_REQUEST_FILE_PATH,
} from "../../agents/coder/src/pi/constants.js";
import type { Mailbox } from "../../agents/mail/src/autoDraft/types.js";
import { GmailMailboxSource } from "../../agents/mail/src/mail/adapters/gmailMailboxSource.js";
import { gmailServer, OWN_ADDRESS } from "../../agents/mail/tests/fakes.js";
import type { CoderSandboxScript } from "./types.js";

export type Proposal = Extract<Envelope, { type: "task.propose" }>;

export type ScheduleStart = Extract<Envelope, { type: "schedule.start" }>;

export type Collect = Extract<EnvelopeDraft, { type: "collect" }> & {
  from: string;
};

export interface Delivery {
  to: string;
  envelope: Envelope;
}

export interface GitHubRequest {
  method: string;
  path: string;
  body: unknown;
}

export const REPOSITORY = "acme/shop";

export const addressOf = (agentName: string) => `agentjam/${agentName}`;

export const ISSUE_URL = "https://github.com/acme/shop/issues/41";

export const pullRequestUrl = (number: number) =>
  `https://github.com/${REPOSITORY}/pull/${number}`;

export const PULL_REQUEST_NUMBER = 8;

export const PULL_REQUEST_URL = pullRequestUrl(PULL_REQUEST_NUMBER);

export const GRAPHQL_PATH = "/graphql";

const PULL_REQUEST_PATH = new RegExp(
  `^/repos/${REPOSITORY}/pulls/(\\d+)(/files|/reviews)?$`,
);

export const CATEGORIES = [
  { label: "Bug", description: "Reports of something broken in our product" },
  {
    label: "Feature request",
    description: "Asks for something our product doesn't do yet",
  },
];

export const BUG_REPORT = {
  from: "pat@example.com",
  subject: "Coupon makes my total a cent off",
  text: "When I apply SAVE10 to a $19.99 cart, checkout charges $17.98.",
  messageId: "<bug-1@example.com>",
};

export const FEATURE_REQUEST = {
  from: "sam@example.com",
  subject: "Dark mode please",
  text: "Could the checkout page get a dark mode?",
  messageId: "<feature-1@example.com>",
};

export const INVESTIGATION = {
  realBug: true,
  rootCause: "applyCoupon() subtracts before rounding the total.",
  confidence: "high",
  suggestedFix: "Round the total before subtracting the coupon.",
  files: ["src/checkout/coupon.ts"],
};

const EMAIL_CATEGORIES: Record<string, string> = {
  [BUG_REPORT.subject]: "Bug",
  [FEATURE_REQUEST.subject]: "Feature request",
};

/**
 * A `MemoryRelay` that records every envelope its agents send and receive, so a test can check what the relay
 * handles itself, such as collects, and what it stamps on deliveries, such as a proposal's principal.
 */
export class RecordingRelay extends MemoryRelay {
  public readonly sent: (EnvelopeDraft & { from: string })[] = [];
  public readonly received: Delivery[] = [];

  public override async connect(
    name: string,
    receive: (envelope: Envelope) => Promise<void>,
    events?: SessionEvents,
    options?: SessionOptions,
  ): Promise<Connection> {
    const connection = await super.connect(
      name,
      async (envelope) => {
        this.received.push({ to: name, envelope });
        await receive(envelope);
      },
      events,
      options,
    );

    const send = async (envelope: EnvelopeDraft) => {
      this.sent.push({ ...envelope, from: name });
      await connection.send(envelope);
    };

    return new Proxy(connection, {
      get: (target, property, receiver) =>
        property === "send" ? send : Reflect.get(target, property, receiver),
    });
  }

  public proposalsTo(agent: string) {
    return this.allProposalsTo(agent).filter(({ prepare }) => !prepare);
  }

  public deliveriesTo(agent: string) {
    return this.received
      .filter(({ to }) => to === agent)
      .map(({ envelope }) => envelope);
  }

  public scheduleStartsTo(agent: string): ScheduleStart[] {
    return this.deliveriesTo(agent).flatMap((envelope) =>
      envelope.type === "schedule.start" ? [envelope] : [],
    );
  }

  public collectsFrom(agent: string): Collect[] {
    return this.sent.flatMap((envelope) =>
      envelope.from === agent && envelope.type === "collect" ? [envelope] : [],
    );
  }

  private allProposalsTo(agent: string): Proposal[] {
    return this.received.flatMap(({ to, envelope }) =>
      to === agent && envelope.type === "task.propose" ? [envelope] : [],
    );
  }
}

const pullRequestRoutes = (number: number): Record<string, () => unknown> => ({
  "GET ": () => ({
    number,
    state: "open",
    html_url: pullRequestUrl(number),
    head: { ref: `agentjam/pull-${number}`, repo: { full_name: REPOSITORY } },
    base: { ref: "main" },
  }),
  "GET /files": () => [],
  "POST /reviews": () => ({
    id: number,
    html_url: `${pullRequestUrl(number)}#pullrequestreview-${number}`,
  }),
});

/**
 * Stands in for GitHub's REST API by stubbing `fetch` for api.github.com, answering what the factory and coder
 * agents call while fixing a bug or building a feature and letting every other request through. Pull requests
 * open numbered from `PULL_REQUEST_NUMBER` up, and every pull request asked for is open on a branch of the
 * repository.
 *
 * Postcondition: until globals are unstubbed, each GitHub request is recorded, and requests no route answers, or
 * whose route answers `undefined`, get a 404.
 *
 * @param overrides What GitHub answers instead, keyed by method and path, such as `GET /repos/acme/shop/pulls/7`.
 * @return The GitHub requests made so far, which grows as more arrive.
 */
export const fakeGitHub = (overrides: Record<string, () => unknown> = {}) => {
  const requests: GitHubRequest[] = [];
  const realFetch = globalThis.fetch;
  let opened = 0;

  const routes: Record<string, () => unknown> = {
    [`GET /repos/${REPOSITORY}`]: () => ({
      id: 42,
      full_name: REPOSITORY,
      default_branch: "main",
      permissions: { push: true },
    }),
    "GET /user": () => ({ id: 7, login: "alice", name: "Alice" }),
    [`POST /repos/${REPOSITORY}/issues`]: () => ({
      number: 41,
      html_url: ISSUE_URL,
    }),
    [`POST /repos/${REPOSITORY}/pulls`]: () => {
      const number = PULL_REQUEST_NUMBER + opened++;

      return { number, html_url: pullRequestUrl(number) };
    },
    [`GET /repos/${REPOSITORY}/actions/runs`]: () => ({
      total_count: 0,
      workflow_runs: [],
    }),
    [`POST ${GRAPHQL_PATH}`]: () => ({
      data: {
        repository: {
          pullRequest: {
            state: "OPEN",
            reviewThreads: { nodes: [] },
            reviews: { nodes: [] },
          },
        },
      },
    }),
  };

  const routeOf = (method: string, path: string) => {
    const [, number, part = ""] = path.match(PULL_REQUEST_PATH) ?? [];

    return (
      overrides[`${method} ${path}`] ??
      (number === undefined
        ? routes[`${method} ${path}`]
        : pullRequestRoutes(Number(number))[`${method} ${part}`])
    );
  };

  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);

      if (url.hostname !== "api.github.com") {
        return realFetch(input, init);
      }

      const text = await request.text();
      const answer = routeOf(request.method, url.pathname)?.();

      requests.push({
        method: request.method,
        path: url.pathname,
        body: text === "" ? undefined : JSON.parse(text),
      });

      // INVARIANT: the one GraphQL request the agents make is a query, which reads and creates nothing.
      const created =
        request.method === "POST" && url.pathname !== GRAPHQL_PATH;

      const response =
        answer === undefined
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : Response.json(answer, { status: created ? 201 : 200 });

      // WARNING: Octokit's paginator reads the next page's address relative to `url`, which only a real fetch sets.
      return Object.defineProperty(response, "url", { value: request.url });
    },
  );

  return requests;
};

export const recordProposedTasks = (agent: Agent) => {
  const tasks: OutgoingTask[] = [];
  const propose = agent.propose.bind(agent);

  vi.spyOn(agent, "propose").mockImplementation(async (...options) => {
    const task = await propose(...options);

    tasks.push(task);

    return task;
  });

  return ({ id }: Proposal) => {
    const task = tasks.find((proposed) => proposed.id === id);

    if (task === undefined) {
      throw new Error(`${agent.name} proposed no task ${id}`);
    }

    return task;
  };
};

/** Stands in for the mail agent's classifier, labeling each test email with its one category. */
export const classifierModel = new Experimental_DecisionMockModelV4({
  supportedQuestionTypes: ["boolean"],
  doDecide: async ({ questions, state }) => {
    const email = JSON.stringify(state);

    const category = Object.entries(EMAIL_CATEGORIES).find(([subject]) =>
      email.includes(subject),
    )?.[1];

    const answers = Object.keys(questions).map((id, index) => [
      id,
      {
        type: "boolean",
        probability: CATEGORIES[index]?.label === category ? 0.9 : 0.1,
      },
    ]);

    return {
      answers: Object.fromEntries(answers),
      usage: { inputTokens: 1000, outputTokens: 2 },
      warnings: [],
    };
  },
});

/** Stands in for the Gmail API the mail agent labels messages through. */
export const gmail = {
  labelMessage: vi.fn(async (_messageId: string, _labels: string[]) => true),
};

export const fakeMailAdapter = () => ({
  getAccountAddresses: async () => ({
    primary: OWN_ADDRESS,
    all: [OWN_ADDRESS],
  }),
  labelMessage: gmail.labelMessage,
});

export const fakeGmailSource = (
  { emailAddress }: Mailbox,
  accessToken: string,
) => new GmailMailboxSource(accessToken, emailAddress, gmailServer.rootUrl);

export const fakeOAuth = (provider: string) => ({
  provider,
  scopes: [],
  authorize: async () => undefined,
  token: async () => `${provider}-token`,
  release: async () => {},
  watch: () => () => {},
});

export const fixingCouponBug = (): CoderSandboxScript => ({
  work: () => ({
    files: {
      [INVESTIGATION_FILE_PATH]: INVESTIGATION,
      [PULL_REQUEST_FILE_PATH]: { title: "Round coupon totals" },
      [PULL_REQUEST_BODY_FILE_PATH]:
        "Rounds the total before subtracting the coupon.",
    },
  }),
});
