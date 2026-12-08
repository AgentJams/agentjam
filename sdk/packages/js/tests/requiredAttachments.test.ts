import { describe, expect, expectTypeOf, it } from "vitest";
import type {
  AttachmentRequirements,
  Envelope,
  IncomingTask,
  Proposal,
  RemoteFile,
  Skill,
} from "../src/index.js";
import { accept, create, defineSkill, MemoryRelay } from "../src/index.js";
import { launch, type LaunchOptions } from "./helpers.js";

const resume = {
  description: "Your CV",
  anyOf: [{ extension: ".pdf" }],
  orPreviousArtifact: true,
};

const summarize: Skill = {
  name: "summarize",
  description: "Summarizes a CV",
  attachments: { mustInclude: { resume } },
  perform: () => "Summarized",
};

const edit = defineSkill({
  name: "edit",
  description: "Edits an explainer",
  attachments: {
    mustInclude: {
      source: {
        description: "The project.json of an explainer, or a video, to edit",
        anyOf: [{ extension: ".json" }, { mimeType: "video/*" }],
        orPreviousArtifact: true,
      },
    },
  },
  perform: async (task) => `Edited ${task.included.source.name}`,
});

const json = (name: string) =>
  new File(["{}"], name, { type: "application/json" });

/** Connects a "bob" with `skills` on a fresh relay, along with an "alice" to propose to it. */
const serveBob = async (skills: NonNullable<LaunchOptions["skills"]>) => {
  const network = new MemoryRelay();
  const bob = await launch({ name: "bob", network, skills });
  const alice = await launch({ name: "alice", network });

  return { bob, alice };
};

const fileOf = (fields: Partial<RemoteFile>) =>
  ({ id: "file", type: "file", name: "file", ...fields }) as RemoteFile;

const proposal = (fields: Partial<Proposal>): Proposal => ({
  from: "alice",
  principal: "guest:alice",
  text: "Summarize my CV",
  skill: "summarize",
  input: undefined,
  attachments: [],
  ...fields,
});

const createBob = (attachments: AttachmentRequirements) =>
  create({
    name: "bob",
    network: new MemoryRelay(),
    skills: [{ ...summarize, attachments }],
  });

describe("required attachments", () => {
  it("are published on the skill's card", async () => {
    const { bob } = await serveBob([summarize]);

    expect(bob.card.skills[0]?.attachments).toEqual({
      mustInclude: { resume },
    });
  });

  it("refuse a proposal without them in checkProposal, listing each one it misses", async () => {
    const { bob } = await serveBob([
      {
        ...summarize,
        attachments: {
          mustInclude: {
            resume,
            letter: {
              description: "A cover letter",
              anyOf: [
                { extension: ".pdf" },
                { extension: ".docx" },
                { mimeType: "application/msword" },
              ],
            },
          },
        },
      },
    ]);

    expect(bob.checkProposal(proposal({}))).toEqual({
      accepted: false,
      reason:
        `The "summarize" skill needs attachments the proposal doesn't include: ` +
        `"resume" (Your CV), which accepts .pdf or a matching file the followed-up task delivered; ` +
        `"letter" (A cover letter), which accepts .pdf, .docx or application/msword`,
    });
  });

  it("match extensions in any case and MIME types by wildcard, ignoring parameters", async () => {
    const { bob } = await serveBob([edit]);
    const proposeEdit = (file: RemoteFile) =>
      bob.checkProposal(proposal({ skill: "edit", attachments: [file] }));

    expect(proposeEdit(fileOf({ name: "PROJECT.JSON" }))).toEqual(accept());
    expect(proposeEdit(fileOf({ mimeType: "Video/MP4; codecs=avc1" }))).toEqual(
      accept(),
    );
    expect(proposeEdit(fileOf({ mimeType: "audio/mpeg" }))).toMatchObject({
      accepted: false,
    });
  });

  it("allow extra files beside the ones they require", async () => {
    const { bob } = await serveBob([summarize]);
    const files = [fileOf({ name: "notes.txt" }), fileOf({ name: "cv.pdf" })];

    expect(bob.checkProposal(proposal({ attachments: files }))).toEqual(
      accept(),
    );
  });

  it("are enforced by a MemoryRelay before the executor sees the proposal", async () => {
    const network = new MemoryRelay();
    await create({ name: "bob", network, skills: [summarize] });
    const received: Envelope[] = [];
    await network.connect("bob", async (envelope) => {
      received.push(envelope);
    });
    const alice = await launch({ name: "alice", network });

    await expect(
      alice.propose("bob", "Summarize my CV", { skill: "summarize" }),
    ).rejects.toThrow(
      `The "summarize" skill needs attachments the proposal doesn't include: "resume" (Your CV)`,
    );
    expect(received).toEqual([]);
  });

  it("hand the task the file that met each one", async () => {
    const { alice } = await serveBob([edit]);

    const task = await alice.propose("bob", "Edit it", {
      skill: "edit",
      attachments: [new File(["x"], "notes.txt"), json("project.json")],
    });

    await expect(task.result()).resolves.toMatchObject([
      { text: "Edited project.json" },
    ]);
  });

  it("are met by a file the followed-up task delivered, unless the follow-up attaches one", async () => {
    const render = defineSkill({
      ...edit,
      perform: (task) =>
        task.previous ? `Edited ${task.included.source.name}` : json("v1.json"),
    });
    const { alice } = await serveBob([render]);
    const first = await alice.propose("bob", "Render it", {
      skill: "edit",
      attachments: [json("draft.json")],
    });
    await first.result();

    const second = await alice.propose("bob", "Shorten it", {
      skill: "edit",
      follows: first.id,
    });
    const third = await alice.propose("bob", "Shorten it again", {
      skill: "edit",
      follows: first.id,
      attachments: [json("v2.json")],
    });

    await expect(second.result()).resolves.toMatchObject([
      { text: "Edited v1.json" },
    ]);
    await expect(third.result()).resolves.toMatchObject([
      { text: "Edited v2.json" },
    ]);
  });

  it("type task.included by their keys", () => {
    type EditTask = Parameters<NonNullable<typeof edit.perform>>[0];

    expectTypeOf<EditTask["included"]["source"]>().toEqualTypeOf<RemoteFile>();
    expectTypeOf<IncomingTask["included"]["any"]>().toEqualTypeOf<
      RemoteFile | undefined
    >();
    // @ts-expect-error The skill requires no "target" attachment.
    expectTypeOf<EditTask["included"]["target"]>();
  });

  it("must follow the network's limits", async () => {
    const requirement = {
      description: "A file",
      anyOf: [{ extension: ".pdf" }],
    };
    const many = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `file${index}`,
          requirement,
        ]),
      );

    await expect(createBob({ mustInclude: many(11) })).rejects.toThrow(
      `The "summarize" skill must require at most 10 attachments`,
    );
    await expect(
      createBob({ mustInclude: { "-resume": requirement } }),
    ).rejects.toThrow(
      `The "summarize" skill's attachment key "-resume" must be 1 to 64 letters, digits, hyphens or underscores, starting with a letter or digit`,
    );
    await expect(
      createBob({
        mustInclude: {
          resume: { ...requirement, description: "x".repeat(501) },
        },
      }),
    ).rejects.toThrow(
      `The "summarize" skill's "resume" attachment description must be at most 500 characters`,
    );
    await expect(
      createBob({ mustInclude: { resume: { ...requirement, anyOf: [] } } }),
    ).rejects.toThrow(
      `The "summarize" skill's "resume" attachment must accept from 1 to 20 file types`,
    );
    await expect(
      createBob({
        mustInclude: {
          resume: { ...requirement, anyOf: [{ extension: "pdf" }] },
        },
      }),
    ).rejects.toThrow(
      `The "summarize" skill's "resume" attachment lists the extension "pdf", which must start with a dot`,
    );
  });
});
