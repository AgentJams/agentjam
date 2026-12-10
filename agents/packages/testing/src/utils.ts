import {
  BUILT_TAG_FILE,
  SkillCommands,
  TemplateCommands,
  Workbench,
  WorkspaceCommands,
  type CommandOutcome,
  type Skill,
  type Workspace,
} from "@agentjam/lib-harness";
import {
  ConnectionRevokedError,
  type AgentProfile,
  type Artifact,
  type IncomingTask,
  type OutgoingTask,
  type TaskUpdate,
} from "@agentjam/sdk";
import type { Sandbox } from "e2b";
import { MongoMemoryServer } from "mongodb-memory-server";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  FENCED_CODE,
  MAX_AGENT_DESCRIPTION_CHARS,
  MAX_SKILL_DESCRIPTION_CHARS,
  MENTIONED_SKILL_FILE,
  MIN_SKILL_DESCRIPTION_CHARS,
} from "./constants.js";
import type {
  ConnectableDatabase,
  FakeCommandHandler,
  FakeSandbox,
  FakeSandboxOptions,
  IssuedGrant,
  LinkAuthorization,
  MemoryMongoOptions,
  OAuthChannel,
  OAuthHolder,
  PackageManifest,
  ProfileDescription,
  UpdateEvent,
} from "./types.js";

export const useMemoryMongo = (
  database: ConnectableDatabase,
  { clearAfterEach = false }: MemoryMongoOptions = {},
) => {
  let mongo: MongoMemoryServer;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await database.connect(mongo.getUri(), { searchIndexes: false });
  });

  if (clearAfterEach) {
    // WARNING: the collections are emptied only once the `afterEach` hooks registered after this call have run.
    // INVARIANT: the documents go and the collections stay, since dropping a collection would drop
    // the unique indexes its model built when the file connected.
    afterEach(async () => {
      const collections = (await database.connection.db?.collections()) ?? [];

      await Promise.all(
        collections.map((collection) => collection.deleteMany({})),
      );
    });
  }

  afterAll(async () => {
    await database.disconnect();
    await mongo.stop();
  });
};

export const artifactText = (artifacts: Artifact[], name: string) => {
  const found = artifacts.find(
    (artifact) => artifact.type === "text" && artifact.name === name,
  );

  if (found?.type !== "text") {
    throw new Error(`Expected a text artifact named ${name}`);
  }

  return found.text;
};

export const watchUpdates = (task: OutgoingTask) => {
  const updates: UpdateEvent[] = [];

  const watched = (async () => {
    for await (const event of task.events()) {
      if (event.type === "update") updates.push(event);
    }
  })();

  watched.catch(() => {});

  return updates;
};

export const foldUpdates = (updates: UpdateEvent[]) => [
  ...new Map(updates.map((update) => [update.key, update])).values(),
];

const IGNORED_UPDATE: Omit<TaskUpdate, "key"> = {
  update: async () => {},
  complete: async () => {},
  fail: async () => {},
};

export const constructFakeStep =
  (updates: string[]): IncomingTask["step"] =>
  async (text, run, { key = text } = {}) => {
    updates.push(text);

    return run({ ...IGNORED_UPDATE, key });
  };

const profileDescriptions = ({
  description,
  skills = [],
}: AgentProfile): ProfileDescription[] => [
  ...(description === undefined
    ? []
    : [
        {
          label: "The agent description",
          description,
          maxChars: MAX_AGENT_DESCRIPTION_CHARS,
        },
      ]),
  ...skills.flatMap(
    ({ name, description: skillDescription, triggers = {} }) => [
      {
        label: `Skill "${name}"`,
        description: skillDescription,
        maxChars: MAX_SKILL_DESCRIPTION_CHARS,
      },
      ...Object.entries(triggers).map(([triggerName, trigger]) => ({
        label: `Trigger "${triggerName}" of "${name}"`,
        description: trigger.description,
        maxChars: MAX_SKILL_DESCRIPTION_CHARS,
      })),
    ],
  ),
];

export const testDescriptionLengths = (profile: AgentProfile) => {
  describe("profile descriptions", () => {
    it.each(profileDescriptions(profile))(
      "$label is at most $maxChars characters",
      ({ description, maxChars }) => {
        expect(description.length).toBeLessThanOrEqual(maxChars);
      },
    );
  });
};

export const missingSkillFiles = (skills: Skill[]) => {
  const paths = skills.flatMap(({ name, files }) =>
    files.map(({ path }) => `${name}/${path}`),
  );

  const mentioned = skills.flatMap(({ name, body, files }) =>
    [
      body,
      ...files
        .filter(({ path }) => path.endsWith(".md"))
        .map(({ text }) => text),
    ].flatMap((text) =>
      [...text.replaceAll(FENCED_CODE, "").matchAll(MENTIONED_SKILL_FILE)].map(
        ([, skill, path]) => `${skill ?? name}/${path}`,
      ),
    ),
  );

  return mentioned.filter((path) => !paths.includes(path));
};

export const testSkillFiles = (directory: string) => {
  describe(`skill files in ${basename(directory)}`, () => {
    it("loads every skill, named after its directory, with a one-line description and a guide", async () => {
      const skills = await SkillCommands.load(directory);

      expect(skills.length).toBeGreaterThan(0);

      skills.forEach(({ name, description, body }) => {
        expect(description.length, name).toBeGreaterThan(
          MIN_SKILL_DESCRIPTION_CHARS,
        );

        expect(description, name).not.toContain("\n");
        expect(body, name).toMatch(/^# /);
      });
    });

    it("points only to skill files that exist", async () => {
      expect(missingSkillFiles(await SkillCommands.load(directory))).toEqual(
        [],
      );
    });
  });
};

const readManifest = (directory: string): PackageManifest =>
  JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));

export const missingPeerDependencies = (directory: string) => {
  const { dependencies = {} } = readManifest(directory);

  return Object.entries(dependencies)
    .filter(([, version]) => version.startsWith("workspace:"))
    .flatMap(([library]) => {
      const { peerDependencies = {} } = readManifest(
        join(directory, "node_modules", library),
      );

      return Object.keys(peerDependencies)
        .filter((peer) => !(peer in dependencies))
        .map((peer) => `${peer}, for ${library}`);
    });
};

export const testPeerDependencies = (directory: string) => {
  it("lists every peer dependency of its libraries in its dependencies", () => {
    expect(
      missingPeerDependencies(directory),
      "The agent's image installs only its dependencies, so add these to them",
    ).toEqual([]);
  });
};

export const testBuiltTag = (
  agent: string,
  directory: string,
  tag: () => Promise<string>,
) => {
  it("has been built since the sandbox template last changed", async () => {
    expect(
      await TemplateCommands.builtTag(directory),
      `The sandbox template changed: run pnpm --filter agentjam-${agent} template:build with E2B_API_KEY set, ` +
        `and commit template/${BUILT_TAG_FILE}`,
    ).toBe(await tag());
  });
};

/**
 * Replaces the E2B sandbox behind `@agentjam/lib-harness` with files held in memory and commands
 * answered by handlers, so an agent's loops run without a sandbox. A command no handler matches
 * succeeds with no output, and every workbench opens, reopens and closes the one fake workspace, and adopts none.
 * `Workbench.uploadSkills` writes to the fake as it is, and is spied on.
 *
 * Precondition: the test file restores mocks between tests, with `restoreMocks` in its Vitest config.
 *
 * @param options Whether `Workbench.close` runs for real, billing the fake's runtime, instead of doing nothing.
 * @return The fake's files by absolute path, the commands run in it, its workspace, and `on`, which
 * adds a handler for commands matching a pattern. Handlers added later are tried first.
 */
export const stubSandbox = ({
  realClose = false,
}: FakeSandboxOptions = {}): FakeSandbox => {
  const files = new Map<string, string | Uint8Array>();
  const commands: string[] = [];
  const handlers: { pattern: RegExp; handler: FakeCommandHandler }[] = [];

  const workspace: Workspace = {
    // WARNING: a plain object rather than a `new Sandbox`, since tests that mock e2b replace its `Sandbox` class.
    sandbox: { sandboxId: "fake" } as unknown as Sandbox,
    runningSince: Date.now(),
    billedSeconds: 0,
  };

  const stored = (path: string) => {
    const file = files.get(path);

    if (file === undefined) throw new Error(`No file at ${path}`);

    return file;
  };

  vi.spyOn(WorkspaceCommands, "shell").mockImplementation(
    async (_sandbox, script): Promise<CommandOutcome> => {
      commands.push(script);

      const matched = handlers.find(({ pattern }) => pattern.test(script));

      return {
        exitCode: 0,
        output: "",
        ...(matched ? await matched.handler(script) : {}),
      };
    },
  );

  vi.spyOn(WorkspaceCommands, "makeDir").mockResolvedValue(undefined);

  vi.spyOn(WorkspaceCommands, "write").mockImplementation(
    async (_sandbox, written) => {
      for (const { path, data } of written) {
        files.set(
          path,
          data instanceof ReadableStream
            ? new Uint8Array(await new Response(data).arrayBuffer())
            : data,
        );
      }
    },
  );

  vi.spyOn(WorkspaceCommands, "remove").mockImplementation(
    async (_sandbox, path) => {
      files.delete(path);
    },
  );

  vi.spyOn(WorkspaceCommands, "readText").mockImplementation(
    async (_sandbox, path) => {
      const file = stored(path);

      return typeof file === "string" ? file : new TextDecoder().decode(file);
    },
  );

  vi.spyOn(WorkspaceCommands, "readBytes").mockImplementation(
    async (_sandbox, path) => {
      const file = stored(path);

      return typeof file === "string" ? new TextEncoder().encode(file) : file;
    },
  );

  vi.spyOn(WorkspaceCommands, "readStream").mockImplementation(
    async (_sandbox, path) => {
      const file = stored(path);

      return new Blob([
        typeof file === "string" ? file : Uint8Array.from(file),
      ]).stream();
    },
  );

  vi.spyOn(WorkspaceCommands, "rename").mockImplementation(
    async (_sandbox, from, to) => {
      files.set(to, stored(from));
      files.delete(from);
    },
  );

  vi.spyOn(WorkspaceCommands, "size").mockImplementation(
    async (_sandbox, path) => stored(path).length,
  );

  const pathsUnder = (directory: string) =>
    [...files.keys()].filter((path) => path.startsWith(`${directory}/`));

  vi.spyOn(WorkspaceCommands, "listFiles").mockImplementation(
    async (_sandbox, directory) =>
      pathsUnder(directory).map((path) => ({
        path,
        bytes: stored(path).length,
      })),
  );

  vi.spyOn(WorkspaceCommands, "emptyDir").mockImplementation(
    async (_sandbox, directory) => {
      for (const path of pathsUnder(directory)) files.delete(path);
    },
  );

  vi.spyOn(Workbench.prototype, "open").mockResolvedValue(workspace);
  vi.spyOn(Workbench.prototype, "reopen").mockResolvedValue(workspace);
  vi.spyOn(Workbench.prototype, "adopt").mockResolvedValue(undefined);
  vi.spyOn(WorkspaceCommands, "setTimeout").mockResolvedValue(undefined);
  vi.spyOn(Workbench.prototype, "carryOver").mockResolvedValue(undefined);
  vi.spyOn(WorkspaceCommands, "kill").mockResolvedValue(undefined);
  vi.spyOn(Workbench.prototype, "uploadSkills");

  const close = vi.spyOn(Workbench.prototype, "close");

  if (!realClose) close.mockResolvedValue(undefined);

  vi.spyOn(Workbench.prototype, "whilePaused").mockImplementation(
    (_workspace, _signal, work) => work(),
  );

  return {
    files,
    commands,
    workspace,
    on: (pattern, handler) => {
      handlers.unshift({ pattern, handler });
    },
  };
};

const holderKey = ({ provider, requester, id }: OAuthHolder) =>
  `${provider}:${requester}:${id}`;

const unsupported = (method: string) => async () => {
  throw new Error(`MemoryOAuthRelay's grants don't support ${method}`);
};

/**
 * Keeps OAuth grants in memory the way AgentJam's credentials service keeps them on the network, for one task or
 * schedule at a time: a holder with no grant gets a fresh link, its callback stores the grant, and its token is read
 * back until the holder is released. Grants are never shared, refreshed or revoked, and choosing, pinning, denying
 * and listing accounts aren't supported.
 *
 * WARNING: a holder doesn't carry its principal, so the requester that holds a link stands in for it.
 *
 * @return The grants channel a session's `credentials.oauth` offers.
 */
export const memoryGrants = (): OAuthChannel => {
  const links = new Map<string, LinkAuthorization>();
  const grants = new Map<string, IssuedGrant>();

  const granted = (holder: OAuthHolder) => {
    const grant = grants.get(holderKey(holder));

    if (!grant) {
      throw new ConnectionRevokedError(holder.provider, "No grant was stored");
    }

    return grant;
  };

  return {
    authorize: async (holder, { requested }) =>
      grants.has(holderKey(holder))
        ? { status: "ready" }
        : { status: "mint", scopes: requested },
    listAccounts: async () => [],
    storeLink: async (link) => {
      links.set(link.state, link);

      return { status: "linked", url: link.url };
    },
    consumeLink: async (_provider, state) => {
      const link = links.get(state);

      if (!link?.holder) return { status: "unknown" };

      return {
        status: "pending",
        principal: link.holder.requester,
        verifier: link.verifier,
        scopes: link.scopes,
      };
    },
    storeGrant: async (grant) => {
      const holder = links.get(grant.state)?.holder;

      links.delete(grant.state);

      if (!holder) {
        return {
          principal: "",
          ready: [],
          unready: [],
          relink: null,
          discard: { keepShared: false },
        };
      }

      const { requester, id } = holder;

      grants.set(holderKey({ provider: grant.provider, requester, id }), grant);

      return {
        principal: requester,
        ready: [{ requester, id }],
        unready: [],
        relink: null,
        discard: null,
      };
    },
    leaseToken: async (holder, name) => {
      const tokens = granted(holder).tokens[name];

      if (!tokens) {
        throw new ConnectionRevokedError(holder.provider, `No ${name} token`);
      }

      return {
        status: "fresh",
        accessToken: tokens.accessToken,
        expiresAt: tokens.expiresAt ?? null,
      };
    },
    readAccount: async (holder) => granted(holder).account,
    release: async (holder) => {
      grants.delete(holderKey(holder));

      return { status: "released", revoke: null };
    },
    pin: unsupported("pin"),
    denyLink: unsupported("denyLink"),
    abandonLink: unsupported("abandonLink"),
    storeRefreshed: unsupported("storeRefreshed"),
    abandonLease: unsupported("abandonLease"),
    reportLost: unsupported("reportLost"),
    revoke: unsupported("revoke"),
    revokeAccount: unsupported("revokeAccount"),
    listHolders: unsupported("listHolders"),
  };
};
