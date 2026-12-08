import type { Chooser, ChooserOption } from "./chooser.js";
import {
  answerChooser,
  constructChooserKey,
  readPinned,
  resolveAccount,
} from "./chooser.js";
import type {
  AccountSelection,
  CredentialSource,
  OAuthConnection,
} from "./connections.js";
import { choosableOf } from "./connections.js";
import { AgentJamError, ConnectionRevokedError } from "./errors.js";
import type { SourceResponse } from "./events.js";
import type { Account } from "./providers.js";
import type {
  ConnectionEvent,
  ConnectionGrant,
  ConnectionHolder,
  ListedAccount,
} from "./vaults/vault.js";
import { UnknownStateError, unconnectedHolder } from "./vaults/vault.js";

/** One of the connections an any-of connection offers, with what the human sees for it. */
export type AnyOfOption = {
  /** The connection, which no skill declares directly. */
  connection: OAuthConnection;
  /** What the chooser shows for it, such as "Gmail or Google Workspace". */
  label: string;
  /** An inline `<svg>` drawn beside its buttons on the chooser, which the page includes as is. Defaults to the connection's `icon`. */
  icon?: string;
};

/** Options for `anyOfConnections()`. */
export type AnyOfConnectionOptions<Option extends string = string> = {
  /** The provider the skill declares, which every action and notice uses, such as `email`. */
  provider: string;
  /** What the human picks an account of, such as "email account". */
  label: string;
  /** The connections the human picks an account from, keyed by a name the skill reads back, such as `gmail`. */
  options: Record<Option, AnyOfOption>;
  /** Reads the id or address of the account a proposal uses, or the key of the option it uses, such as its `account` input. */
  select?: (selection: AccountSelection) => string | undefined;
};

/** What a task reads through an any-of connection: the option it uses, that option's account, and a token for it. */
export type AnyOfCredentials<Option extends string = string> = {
  option: Option;
  account: Account | undefined;
  token: string;
};

/** An account the principal connected through one of an any-of connection's options. */
export type AnyOfAccount<Option extends string = string> = ListedAccount & {
  option: Option;
};

/** A connection to one account of whichever of several providers the human picks, such as Gmail or Outlook. */
export type AnyOfConnection<Option extends string = string> =
  CredentialSource & {
    /** Marks an any-of connection. */
    readonly kind: "any-of";
    readonly label: string;
    readonly options: Readonly<Record<Option, AnyOfOption>>;
    /** Returns the option, account and a current token `holder` is pinned to, and throws `ConnectionRevokedError` once access is lost. */
    credentials(holder: ConnectionHolder): Promise<AnyOfCredentials<Option>>;
    /** Returns the account `holder` is pinned to, and throws `ConnectionRevokedError` once access is lost. */
    account(holder: ConnectionHolder): Promise<Account | undefined>;
    /** Pins `to` to the option and account `from` uses, if any, so it keeps them once `from` is released. */
    handOver(from: ConnectionHolder, to: ConnectionHolder): Promise<void>;
    /** Answers a request to the connection's account chooser, or returns undefined when `url` isn't one. */
    respond(url: string | URL): Promise<SourceResponse | undefined>;
    /** Refuses every callback, which reach the options' connections instead, so the callback router tries those. */
    callback(url: string | URL): Promise<ConnectionGrant>;
    /** Lists the accounts the principal of `grant` connected through each option. */
    accounts(grant: ConnectionGrant): Promise<AnyOfAccount<Option>[]>;
    /** Revokes the principal's account `accountId` of `option`, or every account of theirs through every option when left out. */
    revoke(
      principal: string,
      option?: Option,
      accountId?: string,
    ): Promise<void>;
  };

/** Whether `source` is an any-of connection, whose options are the connections that hold its accounts. */
export const isAnyOfConnection = (source: object): source is AnyOfConnection =>
  "kind" in source && source.kind === "any-of";

/** The connections `source` holds its accounts in: its options for an any-of connection, else itself. */
export const leavesOf = (source: CredentialSource): CredentialSource[] =>
  isAnyOfConnection(source)
    ? Object.values<AnyOfOption>(source.options).map(
        ({ connection }) => connection,
      )
    : [source];

const constructChooserOption = ([option, { connection, label, icon }]: [
  string,
  AnyOfOption,
]): ChooserOption => {
  const choosable = choosableOf(connection);
  if (!choosable) {
    throw new AgentJamError(
      `The "${option}" option of an any-of connection must come from oauthConnection() or a platform preset`,
    );
  }

  return {
    option,
    provider: connection.provider,
    label,
    icon: icon ?? choosable.icon,
    vault: choosable.vault,
  };
};

/** Re-emits an option's event as the any-of connection's own, naming the option's provider on ready accounts. */
const asUmbrellaEvent = (
  provider: string,
  event: ConnectionEvent,
): ConnectionEvent =>
  event.type === "ready"
    ? { ...event, provider, via: event.via ?? event.provider }
    : { ...event, provider };

/**
 * Connects a skill to one account of whichever provider the human picks, such as Gmail or Outlook. The relay sees
 * one connection under `provider`, the agent's own chooser lists the human's accounts across every option when there
 * are several, and each task or schedule is pinned to the one account it uses.
 *
 * @param options The provider to declare, what the human picks, the connections to pick from, and how a proposal names its account.
 * @returns A connection to list in a skill's `connections`, whose `credentials()` name the option the task uses.
 * @throws {AgentJamError} If it has fewer than two options, two options share a provider, or an option isn't an `oauthConnection()`.
 */
export const anyOfConnections = <Option extends string>({
  provider,
  label,
  options,
  select,
}: AnyOfConnectionOptions<Option>): AnyOfConnection<Option> => {
  const entries = Object.entries<AnyOfOption>(options);
  const providers = new Set(
    entries.map(([, { connection }]) => connection.provider),
  );

  if (entries.length < 2 || providers.size !== entries.length) {
    throw new AgentJamError(
      `The ${provider} any-of connection needs at least two options, each with its own provider`,
    );
  }

  if (providers.has(provider)) {
    throw new AgentJamError(
      `The ${provider} any-of connection can't share its provider with one of its options`,
    );
  }

  const [first] = entries;
  const choosable = choosableOf(first![1].connection)!;
  const listeners = new Set<(event: ConnectionEvent) => void>();
  const emit = (event: ConnectionEvent) => {
    for (const listener of listeners) listener(event);
  };

  const chooser: Chooser = {
    provider,
    label,
    redirectUri: choosable.redirectUri,
    key: constructChooserKey(choosable.clientSecret),
    options: entries.map(constructChooserOption),
    emit,
  };

  for (const [, { connection }] of entries) {
    connection.watch((event) => emit(asUmbrellaEvent(provider, event)));
  }

  const connectionOf = (option: string) =>
    (options as Record<string, AnyOfOption>)[option]!.connection;

  const pinnedOf = async (holder: ConnectionHolder) => {
    const pinned = await readPinned(chooser, holder);
    if (!pinned) throw new ConnectionRevokedError(provider, unconnectedHolder);

    return {
      option: pinned.option.option as Option,
      connection: connectionOf(pinned.option.option),
      account: pinned.account,
    };
  };

  const accountsOf = async (grant: ConnectionGrant) => {
    const listed = await Promise.all(
      entries.map(async ([option, { connection }]) =>
        (await connection.accounts(grant)).map((account) => ({
          ...account,
          option: option as Option,
        })),
      ),
    );

    return listed.flat();
  };

  return {
    kind: "any-of",
    provider,
    label,
    scopes: [],
    options,

    authorize: (grant, { input, account, pinTo } = {}) =>
      resolveAccount(chooser, grant, {
        hint: account ?? select?.({ input }),
        pinTo,
      }),

    constructAccessUrl: async (grant) => {
      const { connection } = await pinnedOf(grant);

      return connection.constructAccessUrl(grant);
    },

    respond: (url) => answerChooser(chooser, new URL(url, chooser.redirectUri)),

    callback: async () => {
      throw new UnknownStateError();
    },

    credentials: async (holder) => {
      const { option, connection } = await pinnedOf(holder);
      const [token, account] = await Promise.all([
        connection.token(holder),
        connection.account(holder),
      ]);

      return { option, account, token };
    },

    token: async (holder, name) => {
      const { connection } = await pinnedOf(holder);

      return connection.token(holder, name);
    },

    account: async (holder) => {
      const { connection } = await pinnedOf(holder);

      return connection.account(holder);
    },

    accounts: accountsOf,

    release: async (holder) => {
      await Promise.all(
        entries.map(([, { connection }]) => connection.release(holder)),
      );
    },

    handOver: async (from, to) => {
      await Promise.all(
        entries.map(([, { connection }]) => connection.handOver(from, to)),
      );
    },

    revoke: async (principal, option, accountId) => {
      const revoked =
        option === undefined ? entries : [[option, options[option]] as const];

      for (const [, { connection }] of revoked) {
        await connection.revoke(principal, accountId);
      }
    },

    listGrants: async () => {
      const grants = await Promise.all(
        entries.map(([, { connection }]) => connection.listGrants()),
      );

      return grants.flat();
    },

    watch: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
};
