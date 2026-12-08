import { SkillCommands, type Skill } from "@agentjam/lib-harness";
import { CRAFT_SKILLS_DIR } from "./constants.js";

class Services {
  private loaded: Promise<Skill[]> | undefined;

  public skills() {
    this.loaded ??= SkillCommands.load(CRAFT_SKILLS_DIR);

    return this.loaded;
  }

  public named(names: string[]): Promise<Skill[]> {
    return Promise.all(names.map((name) => this.one(name)));
  }

  public async one(name: string): Promise<Skill> {
    const skill = (await this.skills()).find(
      (candidate) => candidate.name === name,
    );

    if (!skill) throw new Error(`The agent ships no skill named ${name}`);

    return skill;
  }
}

export const CraftServices = new Services();
