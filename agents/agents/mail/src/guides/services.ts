import {
  SkillCommands,
  SkillServices,
  type Skill,
} from "@agentjam/lib-harness";
import type { MailProvider } from "../mail/types.js";
import {
  GUIDES_DIR,
  REPLY_GUIDE_NAME,
  SEARCH_GUIDE_NAMES,
} from "./constants.js";
import type { GuideNeeds } from "./types.js";

/**
 * Serves the agent's skill files, the guides in `skills/` a model reads while it works. They are called
 * guides in the code because a skill, in this agent, is what a requester proposes a task for.
 */
class Services {
  private loaded: Promise<Skill[]> | undefined;

  public all() {
    this.loaded ??= SkillCommands.load(GUIDES_DIR);

    return this.loaded;
  }

  public async guide(name: string) {
    const guides = await this.all();
    const guide = guides.find((candidate) => candidate.name === name);

    if (guide === undefined) {
      throw new Error(`No guide is named ${name}`);
    }

    return guide;
  }

  public replyGuide() {
    return this.guide(REPLY_GUIDE_NAME);
  }

  public async for(provider: MailProvider, { queries, drafts }: GuideNeeds) {
    const names = [
      ...(queries ? [SEARCH_GUIDE_NAMES[provider]] : []),
      ...(drafts ? [REPLY_GUIDE_NAME] : []),
    ];

    return Promise.all(names.map((name) => this.guide(name)));
  }

  public readTool(guides: Skill[]) {
    return SkillServices.readSkillTool(guides, []);
  }
}

export const GuideServices = new Services();
