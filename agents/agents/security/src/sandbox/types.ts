import type { Workspace } from "@agentjam/lib-harness";
import type { Login } from "../blackbox/types.js";
import type { PinnedScope, ProxyPolicy } from "../scope/types.js";

/**
 * The time a run that calls no model should take and must stop at, and the most its sandbox's time
 * may cost, which no model's price changes.
 */
export interface SandboxBudget {
  targetMs: number;
  ceilingMs: number;
  maxCents: number;
}

/** One step of the sandbox's lockdown, or one check of its preflight, and whether it held. */
export interface EnforcementStep {
  name: string;
  ok: boolean;
  detail: string;
}

/** What a sandbox is opened for: the scope it is held to, and the test accounts to sign in with. */
export interface Engagement {
  scope: PinnedScope;
  /** The first test account and then the second, or neither. */
  logins: Login[];
  /** Whether the proxy forwards only reads, for a run that must submit nothing. */
  readOnly?: boolean;
  /** Whether a one-off task's sandbox is kept for a follow-up, which may take it over. */
  keepable?: boolean;
  /** The earlier task whose kept sandbox this one may take over, which is the one its conversation goes on from. */
  adopts?: string | undefined;
}

/** A task's sandbox, held to its scope, with what was proven about that when it opened. */
export interface Enclosure {
  workspace: Workspace;
  policy: ProxyPolicy;
  enforcement: EnforcementStep[];
  /** Whether the sandbox is an earlier task's, with every file that task wrote. */
  filesKept: boolean;
}
