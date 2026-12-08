import { AgentDeclinedError } from "@agentjam/sdk";
import { ScopeCommands } from "./commands.js";
import type { PinnedScope, Scope } from "./types.js";
import { isPublicAddress } from "./utils.js";

class Services {
  public async pin(scope: Scope): Promise<PinnedScope> {
    if (scope.hostKind === "address") {
      return { ...scope, address: scope.host };
    }

    // INVARIANT: the host is resolved once, here, on the agent's own machine. Nothing in the sandbox
    // resolves it again.
    const addresses = await ScopeCommands.resolve(scope.host).catch(() => []);
    const [address] = addresses;

    if (address === undefined) {
      throw new AgentDeclinedError(
        `${scope.host} has no IPv4 address the test could be held to, so nothing was tested.`,
      );
    }

    // WARNING: one address off the public internet refuses the whole test, even when another of
    // the host's addresses is public, since a name that also points into a private network is
    // what a DNS rebinding looks like.
    const offLimits = addresses.find((found) => !isPublicAddress(found));

    if (offLimits !== undefined) {
      throw new AgentDeclinedError(
        `${scope.host} resolves to ${offLimits}, which isn't on the public internet, so nothing was tested.`,
      );
    }

    return { ...scope, address };
  }
}

export const ScopeServices = new Services();
