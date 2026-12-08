import type { Skill } from "@agentjam/lib-harness";
import type {
  AddressedProspect,
  OutreachProspect,
  SkippedProspect,
} from "./types.js";

export const isSkipped = (outcome: object): outcome is SkippedProspect =>
  "reason" in outcome;

export const batchesOf = <Item>(items: Item[], size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );

export const prospectFacts = ({
  name,
  title,
  company,
  location,
  headline,
  rationale,
  notes,
}: OutreachProspect) => [
  `Name: ${name}`,
  ...(title ? [`Title: ${title}`] : []),
  ...(company ? [`Company: ${company}`] : []),
  ...(location ? [`Location: ${location}`] : []),
  ...(headline ? [`Headline: ${headline}`] : []),
  ...(rationale ? [`Why they are on the list: ${rationale}`] : []),
  ...(notes ? [`Notes: ${notes}`] : []),
];

export const prospectEntry = ({ prospect, to }: AddressedProspect) => ({
  name: prospect.name,
  email: to,
  ...(prospect.threadId ? { threadId: prospect.threadId } : {}),
  facts: prospectFacts(prospect),
});

export const styleGuide = ({ body, files }: Skill) =>
  [body, ...files.map(({ path, text }) => `## ${path}\n\n${text}`)].join(
    "\n\n",
  );
