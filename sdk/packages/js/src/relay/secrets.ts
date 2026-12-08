import { AgentJamError } from "../errors.js";
import type { Awaitable, ConnectionFetch } from "../types.js";
import type { CredentialChannel, SecretGrant } from "./relay.js";

/** A stand-in for a provider credential that a `MemoryRelay` holds for every human. */
export type SecretStub = {
  /** The base URL relative requests resolve against. Defaults to `https://<provider>.test`. */
  baseUrl?: string;
  /** The non-secret fields `connectionConfig()` returns. Defaults to the base URL as `baseUrl`. */
  config?: Record<string, string>;
  /** Answers each request a task sends through `connectionFetch()`, in place of the provider. Defaults to an empty 200. */
  fetch?: (request: Request) => Awaitable<Response>;
};

/** Hands each request of a secret connection to its provider's stub, which holds the credential for every human. */
export const constructStubChannel = (
  stubs: Record<string, SecretStub>,
): CredentialChannel => {
  const findStub = ({ provider }: SecretGrant) => {
    const stub = stubs[provider];
    if (!stub) {
      throw new AgentJamError(
        `This MemoryRelay holds no ${provider} credential, so pass a stub for it in secrets`,
      );
    }

    return { ...stub, base: stub.baseUrl ?? `https://${provider}.test` };
  };

  return {
    authorize: async (grant) => {
      findStub(grant);
      return undefined;
    },
    release: async () => {},
    config: async (grant) => {
      const { config, base } = findStub(grant);
      return config ? { ...config } : { baseUrl: new URL(base).href };
    },
    fetch: async (grant, ...[input, init]: Parameters<ConnectionFetch>) => {
      const { fetch, base } = findStub(grant);
      const target = input instanceof Request ? input.url : input.toString();
      const isPath = target.startsWith("/") && !target.startsWith("//");
      const request = new Request(
        isPath ? `${base.replace(/\/$/, "")}${target}` : target,
        input instanceof Request ? new Request(input, init) : init,
      );

      return fetch ? fetch(request) : new Response("", { status: 200 });
    },
  };
};
