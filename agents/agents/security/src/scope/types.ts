export type ScopeScheme = "http" | "https";

/** Whether a scope's host is a hostname or an IPv4 address written out. */
export type HostKind = "name" | "address";

/** The one origin a task is authorized to test, which every layer of enforcement is built from. */
export interface Scope {
  origin: string;
  scheme: ScopeScheme;
  host: string;
  hostKind: HostKind;
  port: number;
}

/**
 * A scope held to the one address its host resolved to when the test started, so a change to the
 * host's DNS during the test can't move the test anywhere else.
 */
export interface PinnedScope extends Scope {
  /** The public IPv4 address every connection of the test is made to. */
  address: string;
}

/** A URL read as a scope, or why it can't be one. */
export type ScopeReading =
  { scope: Scope; refusal: undefined } | { scope: undefined; refusal: string };

/**
 * What the sandbox's proxy lets through to a scope, written to the sandbox as the JSON
 * `template/sec/policy.py` reads.
 */
export interface ProxyPolicy extends PinnedScope {
  /** Every method the proxy forwards. Any other is refused. */
  methods: string[];
  /** The methods among them that change state, which the lower cap applies to. */
  writeMethods: string[];
  requestsPerMinute: number;
  requestBurst: number;
  writesPerMinute: number;
  writeBurst: number;
  /** How long the proxy holds a request for its turn before refusing it. */
  maxWaitSeconds: number;
}
