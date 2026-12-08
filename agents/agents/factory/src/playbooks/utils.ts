import type { Skill } from "@agentjam/lib-harness";
import { attachment } from "@agentjam/sdk";
import { GUIDE_MIME_TYPE } from "./constants.js";

export const guideFileName = ({ name }: Skill) => `${name}.md`;

export const guideAttachment = (skill: Skill) =>
  attachment(skill.body, {
    name: guideFileName(skill),
    mimeType: GUIDE_MIME_TYPE,
  });
