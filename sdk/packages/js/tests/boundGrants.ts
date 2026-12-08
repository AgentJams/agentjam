import { leavesOf } from "../src/anyOf.js";
import { bindGrantVault } from "../src/connections.js";
import type { ConnectionHolder, CredentialSource } from "../src/index.js";
import { GrantBook } from "../src/relay/grantBook.js";
import type { Revocation } from "../src/vaults/remote.js";

type BoundGrantsOptions = {
  /** The human every holder serves, unless `principals` names its own. */
  principal?: string;
  /** The human each holder serves, by the holder's id. */
  principals?: Record<string, string>;
};

const keyOf = ({ requester, id }: ConnectionHolder) =>
  JSON.stringify([requester, id]);

/**
 * Keeps the grants of the connections it binds in memory, as a relay that holds grants does, for tests that drive
 * a connection without an agent. Every holder is known work, and a lost grant's holders wait on their human.
 */
export class BoundGrants {
  /** The revocations the bound connections announced to the requesters whose work held them. */
  public readonly announced: Revocation[] = [];
  /** The lost grants whose holders the bound connections asked to connect again. */
  public readonly lost: Revocation[] = [];
  public readonly book: GrantBook;
  /** The providers each holder waits on its human to connect again, by holder. */
  private readonly awaiting = new Map<string, string[]>();

  public constructor({
    principal = "alice@example.com",
    principals = {},
  }: BoundGrantsOptions = {}) {
    this.book = new GrantBook(
      (_executor, holder) => ({
        principal: principals[holder.id] ?? principal,
        awaiting: this.awaiting.get(keyOf(holder)) ?? [],
      }),
      () => {},
    );
  }

  /** Lets `source` keep its grants here as `agent`'s, as connecting an agent that declares it does. */
  public bind<Source extends CredentialSource>(
    source: Source,
    agent = "inbox",
  ) {
    for (const leaf of leavesOf(source)) {
      bindGrantVault(leaf, agent, {
        channel: () => this.book.channelFor(agent),
        announce: async (revocation) => {
          this.announced.push(revocation);
        },
        requireAgain: async (loss) => {
          this.lost.push(loss);
          for (const holder of loss.holders) {
            const awaited = this.awaiting.get(keyOf(holder)) ?? [];
            this.awaiting.set(keyOf(holder), [...awaited, leaf.provider]);
          }

          return [];
        },
      });
    }

    return source;
  }
}
