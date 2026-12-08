import { SkillCommands, type Skill } from "@agentjam/lib-harness";
import {
  FEATURE_PLAYBOOKS,
  INVESTIGATION_PLAYBOOKS,
  PLAYBOOKS_DIR,
  POSTMORTEM_PLAYBOOKS,
} from "./constants.js";

class Services {
  private loaded: Promise<Skill[]> | undefined;

  public all(): Promise<Skill[]> {
    this.loaded ??= SkillCommands.load(PLAYBOOKS_DIR);

    return this.loaded;
  }

  public forInvestigation() {
    return this.named(INVESTIGATION_PLAYBOOKS);
  }

  public forFeatures() {
    return this.named(FEATURE_PLAYBOOKS);
  }

  public forPostmortems() {
    return this.named(POSTMORTEM_PLAYBOOKS);
  }

  private async named(names: string[]) {
    return (await this.all()).filter(({ name }) => names.includes(name));
  }
}

export const PlaybookServices = new Services();
