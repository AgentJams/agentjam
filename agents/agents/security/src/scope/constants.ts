import type { ScopeScheme } from "./types.js";

export const DEFAULT_PORTS: Record<ScopeScheme, number> = {
  http: 80,
  https: 443,
};

// INVARIANT: these match NON_PUBLIC_BLOCKS in template/sec/policy.py, so the host and the sandbox's
// proxy agree on which addresses are never a website. They are the ranges E2B's own egress filter
// always denies, with the unspecified, multicast and reserved ranges added.
export const NON_PUBLIC_IPV4_BLOCKS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "168.63.129.16/32",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

export const PRIVATE_NAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
];

export const READ_METHODS = ["GET", "HEAD", "OPTIONS"];

// INVARIANT: DELETE is in neither list, since the rules of engagement bar deleting data whoever
// the task is signed in as.
export const SIGNED_OUT_WRITE_METHODS = ["POST"];

export const TEST_ACCOUNT_WRITE_METHODS = ["POST", "PUT", "PATCH"];

export const REQUESTS_PER_MINUTE = 300;

export const REQUEST_BURST = 20;

export const WRITES_PER_MINUTE = 20;

export const WRITE_BURST = 5;

export const MAX_WAIT_SECONDS = 15;
