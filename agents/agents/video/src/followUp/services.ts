import {
  findRecappedFile,
  type Agent,
  type Attachment,
  type IncomingTask,
  type Proposal,
  type RemoteFile,
  type TaskRecap,
} from "@agentjam/sdk";
import { MAKE_SKILL } from "../agent/constants.js";
import type { Canvas, SourceFootage } from "../editing/types.js";
import {
  editableFile,
  editDocuments,
  editImages,
  referenceFiles,
} from "../editing/utils.js";
import { PROJECT_FILE } from "../production/constants.js";
import { EDIT_PROJECT_FILE, EDITED_FILE } from "../studio/constants.js";
import type { EarlierProject, EditInput, EditRequest } from "./types.js";

class Services {
  public findSourceProblem({
    input,
    attachments,
    previous,
  }: Proposal<EditInput>) {
    const attached = editableFile(attachments);

    const delivered = editableFile(
      previous?.artifacts.filter(
        (artifact): artifact is RemoteFile => artifact.type === "file",
      ) ?? [],
    );

    if (input.canvas !== undefined && attached?.kind === "project") {
      return `A canvas makes a video from nothing, so it can't also remake the attached ${attached.file.name}`;
    }

    if (input.canvas !== undefined || attached || delivered) return undefined;

    return (
      `Attach a video or an explainer's ${PROJECT_FILE} to edit, follow up on a task that delivered one, ` +
      "or set canvas to make a video from nothing"
    );
  }

  /**
   * Works out what an edit task edits. A project file attached to the task wins, then a video, unless
   * the task sets a canvas, which the edit is built over instead. Otherwise, a follow-up edits the
   * explainer project the earlier task delivered, or changes the earlier task's edit: the
   * `EDIT_PROJECT_FILE` that edit delivered, on the video or canvas it was made on, reading only the
   * files attached to the follow-up, since the earlier ones are already in the project. A project
   * from the recap names the task that delivered it, whose sandbox the edit can take over. The
   * platform leaves earlier artifacts out of a recap past its attachment limit, so a follow-up whose
   * earlier project is missing says so and starts the edit over from the earlier task's files.
   *
   * @param task The edit task, whose `previous` recaps the task it follows up on, if any.
   * @param agent The agent running the task, which recalls earlier tasks in a chain of follow-ups.
   * @return The project, video or canvas to edit, or undefined when there's nothing to edit.
   */
  public async editRequest(
    task: IncomingTask<EditInput>,
    agent: Agent,
  ): Promise<EditRequest | undefined> {
    const { attachments, previous, input } = task;
    const { canvas } = input;
    const attached = editableFile(attachments);

    const attachedProject = attachments.find(
      ({ name }) => name === EDIT_PROJECT_FILE,
    );

    const earlier = attachedProject && {
      project: attachedProject,
      added: attachments,
    };

    // INVARIANT: `findSourceProblem` refuses a canvas sent with a project to remake.
    if (attached?.kind === "project") return attached;

    if ((attached !== undefined && canvas === undefined) || !previous)
      return this.studioRequest(attachments, canvas, earlier);

    const project =
      canvas === undefined
        ? findRecappedFile(previous, PROJECT_FILE)
        : undefined;

    if (project) return { kind: "project", file: project };

    const files = [
      ...(await this.chainAttachments(previous, task.from, agent)),
      ...attachments,
    ];

    const recappedProject = findRecappedFile(previous, EDIT_PROJECT_FILE);

    if (earlier) return this.studioRequest(files, canvas, earlier);

    if (recappedProject) {
      return this.studioRequest(files, canvas, {
        project: recappedProject,
        follows: {
          taskId: previous.id,
          video: findRecappedFile(previous, EDITED_FILE),
        },
        added: attachments,
      });
    }

    if (previous.skill === MAKE_SKILL && previous.status === "completed") {
      await task.update(
        `The earlier edit's ${EDIT_PROJECT_FILE} didn't come with this follow-up, so the edit starts over`,
      );
    }

    return this.studioRequest(files, canvas);
  }

  private studioRequest(
    files: Attachment[],
    canvas: Canvas | undefined,
    earlier?: EarlierProject,
  ): EditRequest | undefined {
    const footage = this.findFootage(files, canvas);

    if (!footage) return undefined;

    const added = earlier?.added ?? files;

    return {
      kind: "studio",
      source: {
        footage,
        images: editImages(added),
        guidance: editDocuments(added),
        references: referenceFiles(added, footage),
        project: earlier?.project,
        follows: earlier?.follows,
      },
    };
  }

  private findFootage(
    files: Attachment[],
    canvas: Canvas | undefined,
  ): SourceFootage | undefined {
    if (canvas) return { kind: "canvas", canvas };

    const editable = editableFile(files);

    return editable?.kind === "video"
      ? { kind: "video", video: editable.file }
      : undefined;
  }

  private async chainAttachments(
    recap: TaskRecap,
    requester: string,
    agent: Agent,
  ): Promise<Attachment[]> {
    if (
      recap.followUp === undefined ||
      editableFile(recap.attachments) !== undefined
    )
      return recap.attachments;

    const earlier = await agent.recallTask({
      requester,
      taskId: recap.followUp.previous,
    });

    return [
      ...(await this.chainAttachments(earlier, requester, agent)),
      ...recap.attachments,
    ];
  }
}

export const FollowUpServices = new Services();
