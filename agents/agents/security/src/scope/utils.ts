import { AgentDeclinedError } from "@agentjam/sdk";
import type { SandboxNetworkOpts } from "e2b";
import {
  DEFAULT_PORTS,
  MAX_WAIT_SECONDS,
  NON_PUBLIC_IPV4_BLOCKS,
  PRIVATE_NAME_SUFFIXES,
  READ_METHODS,
  REQUEST_BURST,
  REQUESTS_PER_MINUTE,
  SIGNED_OUT_WRITE_METHODS,
  TEST_ACCOUNT_WRITE_METHODS,
  WRITE_BURST,
  WRITES_PER_MINUTE,
} from "./constants.js";
import type {
  PinnedScope,
  ProxyPolicy,
  Scope,
  ScopeReading,
  ScopeScheme,
} from "./types.js";

// INVARIANT: the URL parser has already rewritten every way of writing an IPv4 address, such as
// 127.1 or 0x7f000001, into four decimal numbers, so this is the only form a hostname holds one in.
const IPV4_ADDRESS = /^\d{1,3}(\.\d{1,3}){3}$/;

const parsedUrl = (url: string, base?: string) => {
  try {
    return new URL(url, base);
  } catch {
    return undefined;
  }
};

const hostOf = ({ hostname }: URL) => hostname.toLowerCase().replace(/\.$/, "");

const portOf = ({ port }: URL, scheme: ScopeScheme) =>
  port === "" ? DEFAULT_PORTS[scheme] : Number(port);

const isScopeScheme = (scheme: string): scheme is ScopeScheme =>
  scheme in DEFAULT_PORTS;

const addressNumber = (address: string) =>
  address.split(".").reduce((number, part) => number * 256 + Number(part), 0);

const isInBlock = (address: string, block: string) => {
  const [base, prefixLength] = block.split("/");
  const blockSize = 2 ** (32 - Number(prefixLength));

  return (
    Math.floor(addressNumber(address) / blockSize) ===
    Math.floor(addressNumber(base!) / blockSize)
  );
};

export const isPublicAddress = (address: string) =>
  !NON_PUBLIC_IPV4_BLOCKS.some((block) => isInBlock(address, block));

const isPrivateName = (host: string) =>
  !host.includes(".") ||
  PRIVATE_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix));

const refused = (refusal: string): ScopeReading => ({
  scope: undefined,
  refusal,
});

/**
 * Reads the website a requester asked to have tested as the scope of its test: the one origin the
 * sandbox's egress allowlist and proxy are built from. A website the sandbox couldn't be held to
 * is refused, as is one that is no public website at all.
 *
 * @param url The website to test, as the requester wrote it.
 * @return The scope, or why the URL can't be one, written for the requester.
 */
export const readScope = (url: string): ScopeReading => {
  const target = parsedUrl(url);
  const scheme = target?.protocol.slice(0, -1);

  if (target === undefined || scheme === undefined || !isScopeScheme(scheme)) {
    return refused(`${url} isn't an http or https website.`);
  }

  if (target.username !== "" || target.password !== "") {
    return refused(
      "The website's URL holds a username or password. Pass a test account as input.login instead.",
    );
  }

  const host = hostOf(target);
  const port = portOf(target, scheme);

  if (host.startsWith("[")) {
    return refused(
      `${host} is an IPv6 address, which the test's sandbox can't be held to. Use the website's hostname.`,
    );
  }

  const hostKind = IPV4_ADDRESS.test(host) ? "address" : "name";

  if (hostKind === "address" ? !isPublicAddress(host) : isPrivateName(host)) {
    return refused(
      `${host} isn't on the public internet, so it isn't a website the test's sandbox may reach.`,
    );
  }

  // WARNING: the sandbox's egress allowlist matches a hostname only on ports 80 and 443, where it
  // reads the Host header or the TLS server name. Any other port could only be allowed by address,
  // which would also open every other website served from that address.
  if (hostKind === "name" && port !== DEFAULT_PORTS[scheme]) {
    return refused(
      `${host} is on port ${port}, and the test's sandbox can only be held to a hostname on port ` +
        `${DEFAULT_PORTS[scheme]}. Propose the test with the website on its default port.`,
    );
  }

  const origin = `${scheme}://${host}${port === DEFAULT_PORTS[scheme] ? "" : `:${port}`}`;

  return {
    scope: { origin, scheme, host, hostKind, port },
    refusal: undefined,
  };
};

export const readTestScope = (
  url: string,
  loginUrl?: string,
  secondLoginUrl?: string,
): ScopeReading => {
  const reading = readScope(url);
  const { scope } = reading;

  if (scope === undefined) {
    return reading;
  }

  const loginPages = Object.entries({
    login: loginUrl,
    secondLogin: secondLoginUrl,
  });

  const offOrigin = loginPages.find(
    ([, page]) => page !== undefined && !isWithinScope(scope, page, url),
  );

  if (offOrigin === undefined) {
    return reading;
  }

  return refused(
    `input.${offOrigin[0]}.loginUrl isn't on ${scope.origin}, and the test never leaves that origin, ` +
      "so it couldn't sign in there. Give a login page on the website itself.",
  );
};

export const scopeOf = (
  url: string,
  loginUrl?: string,
  secondLoginUrl?: string,
): Scope => {
  const { scope, refusal } = readTestScope(url, loginUrl, secondLoginUrl);

  if (scope === undefined) throw new AgentDeclinedError(refusal);

  return scope;
};

export const isWithinScope = (
  scope: Scope,
  url: string,
  base: string = scope.origin,
) => {
  // WARNING: URL parsers disagree on what a backslash or whitespace in a URL means, so a URL
  // holding either is outside the scope here and in template/sec/policy.py, whichever way each reads it.
  const target = /[\s\\]/.test(url) ? undefined : parsedUrl(url, base);

  return (
    target !== undefined &&
    target.protocol === `${scope.scheme}:` &&
    target.username === "" &&
    hostOf(target) === scope.host &&
    portOf(target, scope.scheme) === scope.port
  );
};

export const sandboxNetwork = ({
  address,
}: PinnedScope): SandboxNetworkOpts => ({
  // INVARIANT: the allowlist holds exactly one entry, an address and never a name or a wildcard, so
  // a subdomain of the host, its parent domain, the host a redirect points to, and wherever the
  // host's name resolves to later are all unreachable.
  // WARNING: E2B dials an allowed name itself, wherever the name resolves to at that moment, so
  // only an address entry holds for a whole test. E2B allows before it denies, so the deny-all
  // below is what makes the one allowed address the only one reachable. An address entry allows
  // every port and name at that address, which the sandbox's firewall and proxy narrow to the
  // scope's port and host.
  allowOut: [address],
  denyOut: ({ allTraffic }) => [allTraffic],
});

export const proxyPolicy = (
  scope: PinnedScope,
  hasTestAccount: boolean,
  readOnly = false,
): ProxyPolicy => {
  const writeMethods = readOnly
    ? []
    : hasTestAccount
      ? TEST_ACCOUNT_WRITE_METHODS
      : SIGNED_OUT_WRITE_METHODS;

  return {
    ...scope,
    methods: [...READ_METHODS, ...writeMethods],
    writeMethods,
    requestsPerMinute: REQUESTS_PER_MINUTE,
    requestBurst: REQUEST_BURST,
    writesPerMinute: WRITES_PER_MINUTE,
    writeBurst: WRITE_BURST,
    maxWaitSeconds: MAX_WAIT_SECONDS,
  };
};
