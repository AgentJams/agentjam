import { MarkdownPromptRenderer } from "@4arch/strompt";
import { truncate } from "@agentjam/lib-utils";
import type { Attachment, IncomingTask } from "@agentjam/sdk";
import { createHash } from "node:crypto";
import {
  EMAIL_ATTACHMENT_NAME,
  MAX_ATTACHMENT_CHARS,
  MAX_SHOWN_ATTACHMENTS,
  MAX_TITLE_CHARS,
  TEXT_FILE_NAME_PATTERN,
  TEXT_MIME_TYPE_PATTERN,
} from "./constants.js";
import {
  emailSchema,
  type BugReport,
  type Email,
  type TextAttachment,
} from "./types.js";

const isTextFile = ({ name, mimeType = "" }: Attachment) =>
  TEXT_MIME_TYPE_PATTERN.test(mimeType) || TEXT_FILE_NAME_PATTERN.test(name);

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const parseEmail = async (file: Attachment): Promise<Email | undefined> => {
  if (file.name !== EMAIL_ATTACHMENT_NAME) {
    return undefined;
  }

  const parsed = emailSchema.safeParse(parseJson(await file.text()));

  return parsed.success ? parsed.data : undefined;
};

export const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

const renderEvidence = (
  request: string,
  email: Email | undefined,
  attachments: TextAttachment[],
  omittedNames: string[],
) => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section("bug report", (section) => {
    section.subsection("Request", (subsection) => {
      subsection.text(request);
    });

    if (email !== undefined) {
      section.subsection("Email", (subsection) => {
        subsection
          .text(`Subject: ${email.subject}`)
          .text(`Date: ${email.date}`)
          .text(`Labels: ${email.labels.join(", ") || "none"}`)
          .text(email.bodyText);
      });
    }

    for (const { name, text } of attachments) {
      section.subsection(`Attachment ${name}`, (subsection) => {
        subsection.text(text);
      });
    }

    if (omittedNames.length > 0) {
      section.subsection("Attachments not shown", (subsection) => {
        subsection.text(omittedNames.join(", "));
      });
    }
  });

  return renderer.render();
};

export const readTextAttachments = async (files: Attachment[]) => {
  const shownFiles = files.filter(isTextFile).slice(0, MAX_SHOWN_ATTACHMENTS);

  const shown: TextAttachment[] = await Promise.all(
    shownFiles.map(async (file) => ({
      name: file.name,
      text: truncate(await file.text(), MAX_ATTACHMENT_CHARS),
    })),
  );

  return {
    shown,
    omittedNames: files
      .filter((file) => !shownFiles.includes(file))
      .map(({ name }) => name),
  };
};

export const readBugReport = async ({
  text,
  attachments,
}: IncomingTask): Promise<BugReport> => {
  const emails = await Promise.all(attachments.map(parseEmail));
  const email = emails.find((parsed) => parsed !== undefined);

  const { shown, omittedNames } = await readTextAttachments(
    attachments.filter((_, index) => emails[index] === undefined),
  );

  const evidence = renderEvidence(text, email, shown, omittedNames);

  return {
    title: (email?.subject || firstLine(text)).slice(0, MAX_TITLE_CHARS),
    sourceKey:
      email === undefined
        ? `report:${createHash("sha256").update(evidence).digest("hex")}`
        : `email:${email.messageId}`,
    evidence,
  };
};
