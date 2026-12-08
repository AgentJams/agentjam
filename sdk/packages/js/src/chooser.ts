import { createHmac, timingSafeEqual } from "node:crypto";
import { ConnectionRevokedError } from "./errors.js";
import type { SourceResponse } from "./events.js";
import {
  constructHtmlPage,
  constructRedirect,
  constructSuccessPage,
} from "./pages.js";
import type { Account } from "./providers.js";
import type {
  BoundLink,
  ConnectionEvent,
  ConnectionGrant,
  ConnectionHolder,
  GrantVault,
} from "./vaults/vault.js";
import { unnamedAccount } from "./vaults/vault.js";

/** @internal A connection whose accounts the chooser offers, such as an any-of connection's Gmail option. */
export type ChooserOption = {
  /** The option's key, such as `gmail`, or the provider of a plain connection. */
  option: string;
  /** The provider of the option's connection, such as `google`. */
  provider: string;
  /** What the human sees, such as "Gmail or Google Workspace". */
  label: string;
  /** The inline `<svg>` drawn beside the option's buttons, such as its provider's logo. */
  icon?: string | undefined;
  vault: GrantVault;
};

/** @internal How a connection picks the account a holder uses, and serves the chooser when the human must pick it. */
export type Chooser = {
  /** The provider the connection is declared under, which leads every chooser link's state. */
  provider: string;
  /** What the human sees for an account of any option, such as "email account". */
  label: string;
  redirectUri: string;
  /** The key that signs chooser links, so a link only opens the chooser of the holder it was minted for. */
  key: Buffer;
  options: ChooserOption[];
  emit: (event: ConnectionEvent) => void;
};

/** @internal What picking a holder's account starts from: an account the proposal names, or a holder to share one with. */
export type AccountRequest = {
  /** An account's id or address, or an any-of option's key, such as a proposal's `account` input. */
  hint?: string | undefined;
  /** A holder of the same principal whose account the holder uses too. */
  pinTo?: ConnectionHolder | undefined;
};

/** @internal An account of one of the chooser's options. */
export type Choice = { option: ChooserOption; account: Account };

type ListedChoice = Choice & { covers: boolean };

type ChooserClaims = ConnectionGrant & {
  expiresAt: number;
  /** The proposal's hint, which narrows the chooser to the option it names or suggests the address it names. */
  hint?: string;
};

/** What a chooser link's hint asks of its page: only the option it names, or connecting the address it names. */
type ChooserHint = {
  narrowed?: ChooserOption | undefined;
  address?: string | undefined;
};

// WARNING: a chooser link lists the principal's addresses to whoever holds it, so it expires with the relay's actions.
const chooserTtlMs = 60 * 60_000;

const signatureSeparator = "~";

/** @internal Derives the key that signs a connection's chooser links from its client secret. */
export const constructChooserKey = (clientSecret: string) =>
  createHmac("sha256", clientSecret)
    .update("agentjam account chooser")
    .digest();

const sign = (key: Buffer, body: string) =>
  createHmac("sha256", key).update(body).digest("base64url");

/** Whether `state` opens this chooser, rather than another connection's or answering a provider's consent. */
const isChooserState = ({ provider }: Chooser, state: string) =>
  state.startsWith(`${provider}.`) && state.includes(signatureSeparator);

const mintChooserLink = (
  { provider, redirectUri, key }: Chooser,
  { requester, id, principal }: ConnectionGrant,
  hint?: string,
) => {
  const claims: ChooserClaims = {
    requester,
    id,
    principal,
    expiresAt: Date.now() + chooserTtlMs,
    ...(hint !== undefined && { hint }),
  };
  const encoded = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const body = `${provider}.${encoded}`;
  const url = new URL(redirectUri);
  url.searchParams.set(
    "state",
    `${body}${signatureSeparator}${sign(key, body)}`,
  );

  return url.toString();
};

const readClaims = ({ key }: Chooser, state: string) => {
  const [body = "", signature = ""] = state.split(signatureSeparator);
  const expected = Buffer.from(sign(key, body));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return undefined;
  }

  const encoded = body.slice(body.lastIndexOf(".") + 1);
  const { expiresAt, hint, ...grant } = JSON.parse(
    Buffer.from(encoded, "base64url").toString(),
  ) as ChooserClaims;

  return expiresAt > Date.now() ? { grant, hint } : undefined;
};

/** Finds the any-of option `hint` names by its key, such as `outlook`, which a plain connection has none of. */
const findNamedOption = ({ options }: Chooser, hint: string | undefined) =>
  options.length > 1 && hint !== undefined
    ? options.find(({ option }) => option.toLowerCase() === hint.toLowerCase())
    : undefined;

const readHint = (chooser: Chooser, hint: string | undefined): ChooserHint => {
  const narrowed = findNamedOption(chooser, hint);

  return narrowed ? { narrowed } : { address: hint };
};

/** @internal Finds the option and account `holder` is pinned to, if it's pinned to any. */
export const readPinned = async (
  { options }: Chooser,
  holder: ConnectionHolder,
): Promise<Choice | undefined> => {
  for (const option of options) {
    try {
      const account = await option.vault.readAccount(holder);

      return { option, account: account ?? unnamedAccount };
    } catch (error) {
      if (!(error instanceof ConnectionRevokedError)) throw error;
    }
  }

  return undefined;
};

const listChoices = async (
  { options }: Chooser,
  grant: ConnectionGrant,
): Promise<ListedChoice[]> => {
  const listed = await Promise.all(
    options.map(async (option) =>
      (await option.vault.listAccounts(grant)).map(({ account, covers }) => ({
        option,
        account,
        covers,
      })),
    ),
  );

  return listed.flat();
};

const isNamed =
  (hint: string) =>
  ({ account }: Choice) =>
    account.id === hint || account.name?.toLowerCase() === hint.toLowerCase();

const boundLinkOf = (
  scopes: Record<string, string[]>,
  { name }: Account,
): BoundLink => ({ scopes, ...(name !== undefined && { loginHint: name }) });

/** Pins `grant` to the chosen account, returning the link that widens its grant first when it lacks scopes. */
const pinChoice = async (
  { option, account }: Choice,
  grant: ConnectionGrant,
) => {
  const outcome = await option.vault.pin(grant, account.id);

  switch (outcome.status) {
    case "pinned":
      return { url: undefined };

    case "uncovered":
      return {
        url: await option.vault.bind(
          grant,
          boundLinkOf(outcome.scopes, outcome.account),
        ),
      };

    case "unknown":
      return undefined;
  }
};

/** Pins `grant` to the human's only account of `option`, or links to its consent or to a chooser narrowed to it. */
const resolveOptionAccount = async (
  chooser: Chooser,
  grant: ConnectionGrant,
  option: ChooserOption,
  listed: ListedChoice[],
) => {
  const offered = listed.filter((choice) => choice.option === option);
  if (offered.length > 1) return mintChooserLink(chooser, grant, option.option);

  return option.vault.authorize(grant, offered[0]?.account.name);
};

/**
 * @internal Pins `grant` to the account its human would pick, or returns where they connect or choose one: the
 * account `request` names or shares, else the only account of the any-of option it names, else their only account,
 * else a consent link when a plain connection has none, else the chooser.
 *
 * @param chooser The connection's chooser.
 * @param grant The task or schedule to pin.
 * @param request The account the proposal names, or the holder whose account `grant` shares.
 * @returns The link the human acts at, or undefined once `grant` is pinned.
 */
export const resolveAccount = async (
  chooser: Chooser,
  grant: ConnectionGrant,
  { hint, pinTo }: AccountRequest = {},
): Promise<string | undefined> => {
  const shared = pinTo && (await readPinned(chooser, pinTo));
  const kept = shared && (await pinChoice(shared, grant));
  if (kept) return kept.url;

  const plain = chooser.options.length === 1 ? chooser.options[0] : undefined;
  const listed = await listChoices(chooser, grant);

  if (hint !== undefined) {
    const named = listed.find(isNamed(hint));
    const settled = named && (await pinChoice(named, grant));
    if (settled) return settled.url;

    const option = findNamedOption(chooser, hint);
    if (option) return resolveOptionAccount(chooser, grant, option, listed);

    return plain
      ? plain.vault.bind(grant, { loginHint: hint })
      : mintChooserLink(chooser, grant, hint);
  }

  if (listed.length === 0 && plain) return plain.vault.authorize(grant);

  const [only] = listed;
  if (only && listed.length === 1) {
    return only.option.vault.authorize(grant, only.account.name);
  }

  return mintChooserLink(chooser, grant);
};

const computeArticle = (label: string) =>
  /^[aeiou]/i.test(label) ? "an" : "a";

/** Describes connecting an account of `option`, naming the address the proposal suggests if any. */
const computeConnectText = (
  option: ChooserOption,
  shown: ListedChoice[],
  address: string | undefined,
) => {
  if (address !== undefined) return `Connect ${address}`;

  const connected = shown.some((choice) => choice.option === option);

  return `Connect ${connected ? "another" : computeArticle(option.label)} ${option.label} account`;
};

const constructChooserPage = (
  { label, options, redirectUri }: Chooser,
  state: string,
  listed: ListedChoice[],
  { narrowed, address }: ChooserHint,
) => {
  const linkTo = (params: Record<string, string>) => {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries({ state, ...params })) {
      url.searchParams.set(name, value);
    }

    return url.toString();
  };

  const offered = narrowed ? [narrowed] : options;
  const shown = listed.filter(({ option }) => offered.includes(option));

  const accounts = shown.map(({ option, account, covers }) => ({
    url: linkTo({ option: option.option, account: account.id }),
    text: account.name ?? account.id,
    caption: covers ? option.label : `${option.label} (asks for more access)`,
    icon: option.icon,
  }));

  const connects = offered.map((option) => ({
    url: linkTo({ option: option.option, connect: "1" }),
    text: computeConnectText(option, shown, address),
    caption: address === undefined ? undefined : option.label,
    icon: option.icon,
  }));

  return constructHtmlPage(200, {
    title: `Choose the ${narrowed ? `${narrowed.label} account` : label} this task uses`,
    options:
      address === undefined
        ? [...accounts, ...connects]
        : [...connects, ...accounts],
  });
};

/** Pins `grant` to the account the human picked, or sends them to widen its grant, telling watchers once it's pinned. */
const pick = async (
  chooser: Chooser,
  option: ChooserOption,
  grant: ConnectionGrant,
  accountId: string,
): Promise<SourceResponse | undefined> => {
  const outcome = await option.vault.pin(grant, accountId);

  switch (outcome.status) {
    case "pinned": {
      const { account } = outcome;
      chooser.emit({
        type: "ready",
        provider: chooser.provider,
        grant,
        account,
        ...(option.provider !== chooser.provider && { via: option.provider }),
      });

      const name = account.name === undefined ? "" : ` ${account.name}`;

      return constructSuccessPage(
        `Your ${option.label} account${name} is connected, so you can close this tab.`,
      );
    }

    case "uncovered":
      return constructRedirect(
        await option.vault.bind(
          grant,
          boundLinkOf(outcome.scopes, outcome.account),
        ),
      );

    case "unknown":
      return undefined;
  }
};

/**
 * @internal Answers a request to a chooser link: the page listing the principal's accounts, a pick of one, which
 * pins the holder, or a request to connect another, which redirects to that option's consent page.
 *
 * @param chooser The connection's chooser.
 * @param url The request's URL.
 * @returns The response, or undefined when `url` isn't a chooser link.
 */
export const answerChooser = async (
  chooser: Chooser,
  url: URL,
): Promise<SourceResponse | undefined> => {
  const query = url.searchParams;
  const state = query.get("state") ?? "";
  if (!isChooserState(chooser, state)) return undefined;

  const claims = readClaims(chooser, state);
  if (!claims) {
    return constructHtmlPage(400, {
      title: "This link expired",
      description: "Ask for a new link to choose the account this task uses.",
    });
  }

  const { grant } = claims;
  const hint = readHint(chooser, claims.hint);

  if (await readPinned(chooser, grant)) {
    return constructSuccessPage(
      "This task already uses an account, so you can close this tab.",
    );
  }

  const option = chooser.options.find(
    (offered) => offered.option === query.get("option"),
  );
  const accountId = query.get("account");
  const picked =
    option && accountId !== null
      ? await pick(chooser, option, grant, accountId)
      : undefined;
  if (picked) return picked;

  if (option && query.has("connect")) {
    const link = hint.address === undefined ? {} : { loginHint: hint.address };

    return constructRedirect(await option.vault.bind(grant, link));
  }

  return constructChooserPage(
    chooser,
    state,
    await listChoices(chooser, grant),
    hint,
  );
};
