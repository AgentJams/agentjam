import { useMemoryMongo } from "@agentjam/lib-testing";
import { create, MemoryRelay, type Agent } from "@agentjam/sdk";
import type * as E2b from "e2b";
import { Secret } from "e2b";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  AGENT_NAME,
  MANAGE_SECRETS_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { SecretCommands } from "../src/credentials/commands.js";
import { MAX_SECRETS_PER_REPOSITORY } from "../src/credentials/constants.js";
import {
  RepositorySecretModel,
  SecretLinkModel,
} from "../src/credentials/models.js";
import { SecretServices } from "../src/credentials/services.js";
import { secretLocationSchema } from "../src/credentials/types.js";
import { database } from "../src/database/models.js";
import { GitHubServices } from "../src/github/services.js";
import { REPOSITORY, textArtifact, USER } from "./fakes.js";

vi.mock("../src/connections/constants.js", () => ({
  githubOAuth: {
    provider: "github-app",
    scopes: [],
    authorize: async () => undefined,
    token: async () => "gh-test-token",
    release: async () => {},
    watch: () => () => {},
  },
}));

vi.mock("e2b", async (importOriginal) => {
  const actual = await importOriginal<typeof E2b>();

  return {
    ...actual,
    Secret: {
      fill: actual.Secret.fill,
      exists: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      destroy: vi.fn(),
    },
  };
});

useMemoryMongo(database);

const BASE_URL = "https://coder.example.com";
const VALUE = "npm_tok3n-value";

const LINK_REQUEST = {
  principal: "alice",
  repositoryId: 42,
  repository: "acme/widgets",
  githubUserId: USER.id,
};

let server: Server;
let origin: string;
let network: MemoryRelay;
let requester: Agent;
let coder: Agent;
let browse: (link: string) => Promise<unknown>;
let browsing: Promise<unknown>;
let pages: Response[];

const storedSecrets = async () => {
  const [secret] = await RepositorySecretModel.find({
    repositoryId: 42,
  }).lean();

  return secret
    ? SecretCommands.forRepository(secret.principal, secret.repositoryId)
    : [];
};

const page = (path: string, init: RequestInit = {}) =>
  fetch(new URL(path, origin), { redirect: "manual", ...init });

const nonceOf = async (response: Response) =>
  /name="nonce" value="([^"]+)"/.exec(await response.clone().text())?.[1];

const post = (
  path: string,
  fields: Record<string, string>,
  from = new URL(BASE_URL).origin,
) =>
  page(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: from,
    },
    body: new URLSearchParams(fields).toString(),
  });

const signIn = async (link: string) => {
  const started = await page(new URL(link).pathname);

  const state = new URL(started.headers.get("location") ?? "").searchParams.get(
    "state",
  );

  const cookie = started.headers.get("set-cookie")?.split(";")[0] ?? "";

  const signedIn = await page(
    `/secrets/callback?code=github-code&state=${state}`,
    { headers: { cookie } },
  );

  pages.push(started, signedIn);

  return signedIn;
};

const press = async (from: Response, fields: Record<string, string>) => {
  const pressed = await post("/secrets/manage", {
    nonce: (await nonceOf(from)) ?? "",
    ...fields,
  });

  pages.push(pressed);

  return pressed;
};

const addSecret = (from: Response, secret: Record<string, string> = {}) =>
  press(from, {
    action: "add",
    host: "npm.pkg.github.com",
    value: VALUE,
    ...secret,
  });

const addThenFinish =
  (...secrets: Record<string, string>[]) =>
  async (link: string) => {
    let current = await signIn(link);

    for (const secret of secrets) {
      current = await addSecret(current, secret);
    }

    await press(current, { action: "done" });
  };

const manageSecrets = async () => {
  const task = await requester.propose(AGENT_NAME, "", {
    skill: MANAGE_SECRETS_SKILL_NAME,
    input: { repository: "acme/widgets" },
  });

  const artifacts = await task.result();

  await browsing;

  return artifacts;
};

const storeSecrets = (...secrets: Record<string, string>[]) => {
  browse = addThenFinish(...secrets);

  return manageSecrets();
};

const storeTwoSecrets = () =>
  storeSecrets({}, { host: "registry.example.com", header: "x-api-key" });

const fillRepository = async () => {
  for (let index = 0; index < MAX_SECRETS_PER_REPOSITORY; index++) {
    await SecretCommands.saveSecret(
      {
        ...LINK_REQUEST,
        principal: "guest:alice",
        host: `registry${index}.example.com`,
        header: "authorization",
      },
      "",
      `coder_repo_${index}`,
      "alice",
    );
  }
};

beforeAll(async () => {
  server = createServer((request, response) => {
    void SecretServices.servePage(
      request,
      response,
      new URL(request.url ?? "/", BASE_URL),
    );
  }).listen(0);

  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("SECRET_FORM_BASE_URL", BASE_URL);

  vi.spyOn(SecretServices, "pause").mockImplementation(
    () => new Promise((resolve) => setTimeout(resolve, 20)),
  );

  vi.spyOn(GitHubServices, "waitForAccess").mockResolvedValue(REPOSITORY);
  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);
  vi.spyOn(GitHubServices, "exchangeCode").mockResolvedValue("ghu_signin");
  vi.spyOn(GitHubServices, "revokeToken").mockResolvedValue();
  vi.mocked(Secret.exists).mockResolvedValue(false);

  pages = [];
  browse = addThenFinish({});
  browsing = Promise.resolve();
  network = new MemoryRelay();

  const handle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  coder = await handle.connect({ skills: AgentServices.skills });

  requester = await (
    await create({ name: "alice", network })
  ).connect({
    onMessage: async ({ text }) => {
      const link = /https:\/\/\S+\/secrets\/[A-Za-z0-9_-]{43}/.exec(text)?.[0];

      // WARNING: a skill finishes once it sees what the page recorded, without waiting for this
      // reply, so the tests await `browsing` for the requests a page makes after that.
      if (link) {
        browsing = browse(link);
        await browsing;
      }

      return "Done.";
    },
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await requester.close();
  await coder.close();
  await SecretLinkModel.deleteMany({});
  await RepositorySecretModel.deleteMany({});
});

describe("Manage Repository Secrets", () => {
  it("stores the value the requester's human enters, without it reaching the requester", async () => {
    const artifacts = await storeSecrets({ prefix: "Bearer " });

    expect(Secret.create).toHaveBeenCalledWith(
      expect.stringMatching(/^coder_repo_[0-9a-f]{32}$/),
      VALUE,
      {
        metadata: {
          repository: "acme/widgets",
          host: "npm.pkg.github.com",
          header: "authorization",
        },
      },
    );

    expect(GitHubServices.revokeToken).toHaveBeenCalledWith("ghu_signin");

    expect(textArtifact(artifacts, "secrets.md")).toBe(
      "@alice finished managing acme/widgets's secrets.\n\n" +
        "## Added\n\n- npm.pkg.github.com (authorization header)\n\n" +
        "## Still stored\n\n- npm.pkg.github.com (authorization header)",
    );

    expect(JSON.stringify(artifacts)).not.toContain(VALUE);

    expect(await storedSecrets()).toEqual([
      {
        host: "npm.pkg.github.com",
        header: "authorization",
        prefix: "Bearer ",
        secretName: expect.stringMatching(/^coder_repo_/),
      },
    ]);
  });

  it("sends every page with headers that keep it out of caches, frames and referrers", async () => {
    await storeSecrets({});

    for (const response of pages) {
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("same-origin");
      expect(response.headers.get("x-frame-options")).toBe("DENY");

      expect(response.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
    }
  });

  it("replaces the secret for a host and header that already has one", async () => {
    await storeSecrets({});
    vi.mocked(Secret.exists).mockResolvedValue(true);
    await storeSecrets({ prefix: "Bearer " });

    expect(Secret.create).toHaveBeenCalledTimes(1);
    expect(Secret.update).toHaveBeenCalledTimes(1);
    expect(await storedSecrets()).toMatchObject([{ prefix: "Bearer " }]);
  });

  it("keeps the page open with what was wrong when a secret's details are refused", async () => {
    let refused = "";

    browse = async (link) => {
      const managed = await signIn(link);
      const added = await addSecret(managed, { host: "not a host" });

      refused = await added.clone().text();
      await press(added, { action: "done" });
    };

    const artifacts = await manageSecrets();

    expect(refused).toContain("alert-error");
    expect(refused).toContain("The host must be an exact hostname");
    expect(Secret.create).not.toHaveBeenCalled();

    expect(textArtifact(artifacts, "secrets.md")).toBe(
      "@alice finished managing acme/widgets's secrets.\n\n## Still stored\n\nNone.",
    );
  });

  it(`refuses a secret beyond the ${MAX_SECRETS_PER_REPOSITORY} a repository holds`, async () => {
    await fillRepository();

    let listed = "";
    let refused = "";

    browse = async (link) => {
      const managed = await signIn(link);

      listed = await managed.clone().text();

      const added = await addSecret(managed);

      refused = await added.clone().text();
      await press(added, { action: "done" });
    };

    await manageSecrets();

    expect(listed).toContain("the most it can hold");
    expect(listed).not.toContain('value="add"');
    expect(refused).toContain("already has 10 secrets");
    expect(Secret.create).not.toHaveBeenCalled();
  });

  it("lets the requester's human delete one secret, then finish", async () => {
    await storeTwoSecrets();

    const [npm] = await storedSecrets();
    let listed = "";

    browse = async (link) => {
      const managed = await signIn(link);

      listed = await managed.clone().text();

      const deleted = await press(managed, {
        action: "delete",
        host: "npm.pkg.github.com",
        header: "authorization",
      });

      await press(deleted, { action: "done" });
    };

    const artifacts = await manageSecrets();

    expect(listed).toContain("npm.pkg.github.com");
    expect(listed).toContain("registry.example.com");
    expect(listed).toContain("added by @alice");
    expect(listed).not.toContain(VALUE);
    expect(Secret.destroy).toHaveBeenCalledTimes(1);
    expect(Secret.destroy).toHaveBeenCalledWith(npm?.secretName);

    expect(textArtifact(artifacts, "secrets.md")).toBe(
      "@alice finished managing acme/widgets's secrets.\n\n" +
        "## Deleted\n\n- npm.pkg.github.com (authorization header)\n\n" +
        "## Still stored\n\n- registry.example.com (x-api-key header)",
    );
  });

  it("deletes every secret at once", async () => {
    await storeTwoSecrets();

    browse = async (link) => {
      const managed = await signIn(link);
      const deleted = await press(managed, { action: "delete-all" });

      expect(await deleted.clone().text()).toContain("No secrets are stored");

      await press(deleted, { action: "done" });
    };

    const artifacts = await manageSecrets();

    expect(Secret.destroy).toHaveBeenCalledTimes(2);
    expect(await storedSecrets()).toEqual([]);

    expect(textArtifact(artifacts, "secrets.md")).toContain(
      "## Still stored\n\nNone.",
    );
  });

  it("refuses a page's buttons once a newer page replaced it", async () => {
    await storeSecrets({});

    let replayed: Response | undefined;

    browse = async (link) => {
      const managed = await signIn(link);

      const deleted = await press(managed, {
        action: "delete",
        host: "registry.example.com",
        header: "authorization",
      });

      replayed = await addSecret(managed, { host: "registry.example.com" });
      await press(deleted, { action: "done" });
    };

    await manageSecrets();

    expect(replayed?.status).toBe(410);
    expect(Secret.create).toHaveBeenCalledTimes(1);
    expect(await storedSecrets()).toHaveLength(1);
  });

  it("ends the link once Done is pressed", async () => {
    let replayed: Response | undefined;

    browse = async (link) => {
      await press(await signIn(link), { action: "done" });
      replayed = await page(new URL(link).pathname);
    };

    await manageSecrets();

    expect(replayed?.status).toBe(410);
  });

  it("refuses a GitHub account other than the one the requester connected", async () => {
    vi.mocked(GitHubServices.getUser).mockResolvedValue({
      id: 99,
      login: "mallory",
      name: "Mallory",
    });

    const { url } = await SecretServices.issueLink(LINK_REQUEST);
    const response = await signIn(url);

    expect(response.status).toBe(403);
    expect(await response.text()).toContain("@mallory");
    expect(GitHubServices.revokeToken).toHaveBeenCalledWith("ghu_signin");
  });

  it("refuses a form sent from another site", async () => {
    const { url } = await SecretServices.issueLink(LINK_REQUEST);
    const nonce = await nonceOf(await signIn(url));

    const response = await post(
      "/secrets/manage",
      {
        nonce: nonce ?? "",
        action: "add",
        host: "npm.pkg.github.com",
        value: VALUE,
      },
      "https://evil.example",
    );

    expect(response.status).toBe(403);
    expect(Secret.create).not.toHaveBeenCalled();
  });

  it("refuses a sign-in that didn't start in the same browser", async () => {
    const { url } = await SecretServices.issueLink(LINK_REQUEST);
    const started = await page(new URL(url).pathname);

    const state = new URL(
      started.headers.get("location") ?? "",
    ).searchParams.get("state");

    const response = await page(
      `/secrets/callback?code=github-code&state=${state}`,
    );

    expect(response.status).toBe(400);
    expect(GitHubServices.exchangeCode).not.toHaveBeenCalled();
  });

  it("reports what changed when the link expires before Done", async () => {
    const link = await SecretServices.issueLink(LINK_REQUEST);

    expect(
      await SecretServices.waitForManagement(
        link.id,
        new Date(Date.now() - 1),
        new AbortController().signal,
      ),
    ).toEqual({ finished: false, added: [], deleted: [] });
  });
});

describe("secretLocationSchema", () => {
  it.each([
    { host: "api.github.com" },
    { host: "api.anthropic.com" },
    { host: "not a host" },
    { host: "npm.pkg.github.com", header: "Host" },
    { host: "npm.pkg.github.com", prefix: "Bearer\n" },
  ])("refuses %o", (input) => {
    expect(secretLocationSchema.safeParse(input).success).toBe(false);
  });

  it("normalizes the host and header to lowercase", () => {
    expect(
      secretLocationSchema.parse({
        host: "NPM.pkg.GitHub.com",
        header: "X-Api-Key",
      }),
    ).toMatchObject({ host: "npm.pkg.github.com", header: "x-api-key" });
  });
});
