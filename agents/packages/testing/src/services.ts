import { MemoryRelay, type Connection } from "@agentjam/sdk";
import { memoryGrants } from "./utils.js";

/**
 * A `MemoryRelay` whose sessions keep OAuth grants for any holder, rather than only for the tasks and schedules their
 * agent runs, so a test can run a connection's consent, callback and token flow without starting a task. Every session
 * of the relay shares one set of grants.
 */
export class MemoryOAuthRelay extends MemoryRelay {
  private readonly heldGrants = memoryGrants();

  public override async connect(
    ...session: Parameters<MemoryRelay["connect"]>
  ): Promise<Connection> {
    const connection = await super.connect(...session);

    return Object.assign(connection, {
      credentials: { ...connection.credentials, oauth: this.heldGrants },
    });
  }
}
