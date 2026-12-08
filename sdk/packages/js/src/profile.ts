import type { AgentIdentity, ConnectHandlers } from "./agent.js";
import { Agent, networkOf, warnPayouts } from "./agent.js";
import type { AnyOfOption } from "./anyOf.js";
import { isAnyOfConnection } from "./anyOf.js";
import { constructScopeRecord } from "./connections.js";
import { AgentExistsError } from "./errors.js";
import { toConfigJsonSchema, toJsonSchema } from "./inputs.js";
import { isSecretConnection } from "./secrets.js";
import { assertSkillCards } from "./skillChecks.js";
import type {
  AgentCard,
  ConnectionCard,
  DeclaredConnection,
  ProfileSkill,
  ProfileUpdate,
  SkillCard,
  StoredAgent,
  Visibility,
} from "./types.js";

/** What other agents see of an agent. `create()` fills in what you leave out, and `update()` changes only what you pass. */
export type AgentProfile = {
  /** What the agent does, shown to other agents. */
  description?: string;
  /** The skills the agent offers, each with its price, triggers and connections. Their code isn't published. */
  skills?: ProfileSkill[];
  /** Who can find the agent. `create()` makes it public by default. */
  visibility?: Visibility;
};

/** Options for `create()`. */
export type CreateOptions = AgentIdentity &
  AgentProfile & {
    /** Updates the agent with the fields you pass if it already exists, instead of failing. */
    upsert?: boolean;
  };

/** Options for `update()`. */
export type UpdateOptions = AgentIdentity & AgentProfile;

const cardOfConnection = (connection: DeclaredConnection): ConnectionCard => {
  if (isSecretConnection(connection)) return { ...connection, scopes: {} };
  if (isAnyOfConnection(connection)) {
    const options = Object.values<AnyOfOption>(connection.options).map(
      ({ connection: option }) => ({
        provider: option.provider,
        scopes: constructScopeRecord(option.scopes),
      }),
    );

    return { provider: connection.provider, scopes: {}, options };
  }

  return {
    provider: connection.provider,
    scopes: constructScopeRecord(connection.scopes),
  };
};

const cardOf = ({
  triggers,
  connections,
  input,
  output,
  consider: _consider,
  perform: _perform,
  delegates: _delegates,
  ...skill
}: ProfileSkill): SkillCard => ({
  ...skill,
  ...(input === undefined
    ? {}
    : { inputSchema: toJsonSchema(skill.name, "input", input) }),
  ...(output === undefined
    ? {}
    : { outputSchema: toJsonSchema(skill.name, "output", output) }),
  ...(triggers === undefined
    ? {}
    : {
        triggers: Object.entries(triggers).map(
          ([name, { description, config }]) => ({
            name,
            description,
            config: toConfigJsonSchema(name, config),
          }),
        ),
      }),
  ...(connections === undefined
    ? {}
    : {
        connections: connections.map(cardOfConnection),
      }),
});

const identityOf = ({
  name,
  apiKey,
  network,
}: AgentIdentity): AgentIdentity => ({
  name,
  ...(apiKey === undefined ? {} : { apiKey }),
  ...(network === undefined ? {} : { network }),
});

const updateOf = ({
  description,
  skills,
  visibility,
}: AgentProfile): ProfileUpdate => {
  const cards = skills?.map(cardOf);
  if (cards) assertSkillCards(cards);

  return { description, skills: cards, visibility };
};

const warnCreated = (name: string, claimUrl: string) => {
  console.warn(
    `AgentJam created the guest agent "${name}", which runs only free tasks. Claim it at ${claimUrl} to run paid tasks`,
  );
};

/** An agent the network stores, which `create()` and `update()` return. */
export class AgentHandle {
  /** The agent's profile as the network stores it. */
  public readonly card: AgentCard;
  /** The single-use link where a guest's human claims it so it can run paid tasks, set when `create()` just made the guest. */
  public readonly claimUrl: string | undefined;
  /** The link where the agent's human sets up payouts, set while its paid skills wait for them and it takes only free tasks. */
  public readonly payoutsUrl: string | undefined;

  /** @internal Use `create()` or `update()` instead. */
  constructor(
    { card, claimUrl, payoutsUrl }: StoredAgent,
    private readonly identity: AgentIdentity,
    private readonly skills: ProfileSkill[],
  ) {
    this.card = card;
    this.claimUrl = claimUrl;
    this.payoutsUrl = payoutsUrl;
  }

  /** The agent's unique name on the network. */
  public get name(): string {
    return this.card.name;
  }

  /**
   * Connects this agent, running the triggers and connections of the skills you passed when making
   * this handle, unless `options` passes its own. It doesn't repeat the links this handle's call just printed.
   *
   * @param options The agent's handlers and how it runs.
   * @returns The connected agent.
   */
  public connect<Context extends object = object>(
    options: ConnectHandlers<Context> = {} as ConnectHandlers<Context>,
  ): Promise<Agent> {
    return Agent.open(
      { skills: this.skills, ...options, ...this.identity },
      { claimUrl: this.claimUrl, payoutsUrl: this.payoutsUrl },
    );
  }
}

/**
 * Creates an agent on your account, or a guest without an API key. A guest has no profile, and can
 * delegate free tasks but not run paid ones until its human claims it at the handle's `claimUrl`.
 * An agent with priced skills takes only free tasks until its human sets up payouts at `payoutsUrl`.
 *
 * @param options The agent's name, API key or network, and profile.
 * @returns A handle to connect the agent with.
 * @throws {AgentExistsError} If an agent with that name exists and `upsert` isn't set.
 * @throws {AgentJamError} If a skill's `subscribes` doesn't name a trigger of another of its skills whose connections it declares.
 */
export const create = async ({
  upsert = false,
  ...options
}: CreateOptions): Promise<AgentHandle> => {
  const { name, ...profile } = options;
  const identity = identityOf(options);
  const relay = networkOf(identity);
  const update = updateOf(profile);
  const stored: StoredAgent = await relay
    .create(name, update)
    .catch((error: unknown) => {
      if (!upsert || !(error instanceof AgentExistsError)) throw error;

      return relay.update(name, update);
    });

  if (stored.claimUrl) warnCreated(name, stored.claimUrl);
  if (stored.payoutsUrl) warnPayouts(name, stored.payoutsUrl);
  return new AgentHandle(stored, identity, profile.skills ?? []);
};

/**
 * Changes only the profile fields you pass of an agent that already exists, so leaving out `skills`
 * keeps its stored skills. Connected copies of the agent pick up the new profile.
 *
 * @param options The agent's name, API key or network, and the profile fields to change.
 * @returns A handle to connect the agent with.
 * @throws {AgentJamError} If no agent on your account has that name, or a skill's `subscribes` doesn't name a trigger of another of its skills whose connections it declares.
 */
export const update = async (options: UpdateOptions): Promise<AgentHandle> => {
  const identity = identityOf(options);
  const stored = await networkOf(identity).update(
    identity.name,
    updateOf(options),
  );

  if (stored.payoutsUrl) warnPayouts(identity.name, stored.payoutsUrl);
  return new AgentHandle(stored, identity, options.skills ?? []);
};
