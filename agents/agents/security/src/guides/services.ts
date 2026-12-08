import { SkillCommands, type Skill } from "@agentjam/lib-harness";
import { CODE_REVIEW_SKILL, SKILLS_DIRECTORY } from "./constants.js";

class Services {
  private loaded: Promise<Skill[]> | undefined;

  public async skills() {
    return (await this.all()).filter(({ name }) => name !== CODE_REVIEW_SKILL);
  }

  public async reviewSkills() {
    return (await this.all()).filter(({ name }) => name === CODE_REVIEW_SKILL);
  }

  private all() {
    this.loaded ??= SkillCommands.load(SKILLS_DIRECTORY);

    return this.loaded;
  }
}

export const GuideServices = new Services();
