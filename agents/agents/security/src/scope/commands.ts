import { lookup } from "node:dns/promises";

class Commands {
  public async resolve(host: string): Promise<string[]> {
    const found = await lookup(host, { all: true, family: 4 });

    return found.map(({ address }) => address);
  }
}

export const ScopeCommands = new Commands();
