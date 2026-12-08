import { SkillCommands, type Skill } from "@agentjam/lib-harness";
import { CRAFT_SKILLS_DIR } from "./constants.js";

class Services {
  private loaded: Promise<Skill[]> | undefined;

  public skills() {
    this.loaded ??= SkillCommands.load(CRAFT_SKILLS_DIR);

    return this.loaded;
  }
}

export const CraftServices = new Services();
