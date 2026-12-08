import { MarkdownPromptRenderer } from "@4arch/strompt";
import type { ModelMessage, SystemModelMessage, UserContent } from "ai";
import {
  CACHE_BREAKPOINT,
  IMAGE_PRUNE_BATCH,
  KEPT_IMAGES,
  PRUNED_IMAGE_NOTE,
} from "./constants.js";
import type { EarlierConversation, FollowUpOptions } from "./types.js";

type ToolContent = Extract<ModelMessage, { role: "tool" }>["content"];
type ToolPart = ToolContent[number];

const isImage = (part: { type: string; mediaType?: string }) =>
  part.type === "file" && (part.mediaType ?? "").startsWith("image");

const isShown = (part: { type: string; mediaType?: string; text?: string }) =>
  isImage(part) || (part.type === "text" && part.text === PRUNED_IMAGE_NOTE);

const shownCount = (part: ToolPart) =>
  part.type === "tool-result" && part.output.type === "content"
    ? part.output.value.filter(isShown).length
    : 0;

const prunedPart = (part: ToolPart, drop: number): ToolPart => {
  if (part.type !== "tool-result" || part.output.type !== "content")
    return part;

  let seen = 0;

  return {
    ...part,
    output: {
      ...part.output,
      value: part.output.value.map((item) => {
        if (!isShown(item)) return item;

        seen += 1;

        return seen <= drop && isImage(item)
          ? { type: "text" as const, text: PRUNED_IMAGE_NOTE }
          : item;
      }),
    },
  };
};

export const pruneImages = (messages: ModelMessage[]): ModelMessage[] => {
  const shown = messages.reduce(
    (total, message) =>
      total +
      (message.role === "tool"
        ? message.content.reduce((count, part) => count + shownCount(part), 0)
        : 0),
    0,
  );

  // INVARIANT: which images go depends only on how many were shown, so the conversation's start stays the
  // same between batches and a provider's prompt cache keeps reading it.
  let remaining = Math.max(
    0,
    Math.floor((shown - KEPT_IMAGES) / IMAGE_PRUNE_BATCH) * IMAGE_PRUNE_BATCH,
  );

  if (remaining === 0) return messages;

  return messages.map((message) => {
    if (message.role !== "tool" || remaining === 0) return message;

    const content = message.content.map((part) => {
      const drop = Math.min(remaining, shownCount(part));

      remaining -= drop;

      return drop === 0 ? part : prunedPart(part, drop);
    });

    return { ...message, content };
  });
};

const withoutBreakpoint = <T extends ModelMessage>(message: T): T => {
  if (message.providerOptions?.anthropic?.cacheControl === undefined)
    return message;

  const { anthropic: _, ...others } = message.providerOptions;

  return { ...message, providerOptions: others };
};

export const withCacheBreakpoint = (messages: ModelMessage[]): ModelMessage[] =>
  // WARNING: moves the mark from wherever an earlier step left it, since Anthropic allows only a few marks per request.
  messages.map((message, index) =>
    index === messages.length - 1
      ? {
          ...message,
          providerOptions: { ...message.providerOptions, ...CACHE_BREAKPOINT },
        }
      : withoutBreakpoint(message),
  );

export const cachedInstructions = (text: string): SystemModelMessage => ({
  role: "system",
  content: text,
  providerOptions: CACHE_BREAKPOINT,
});

export const withoutImages = (messages: ModelMessage[]): ModelMessage[] =>
  messages.map((message) =>
    message.role === "tool"
      ? {
          ...withoutBreakpoint(message),
          content: message.content.map((part) =>
            prunedPart(part, Number.MAX_SAFE_INTEGER),
          ),
        }
      : withoutBreakpoint(message),
  );

const followUpNote = (
  { resumed }: EarlierConversation,
  { filesKept }: FollowUpOptions,
) => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section("follow-up", (followUpSection) => {
    followUpSection.subsection("Where you are", (subsection) => {
      subsection.text(
        resumed
          ? "Another session started this task and left before it finished, and the conversation above is how far it came. Carry on from where it stops rather than starting again."
          : "The conversation above is the earlier task this one follows up on. Build on what it found and made rather than starting again, and work on the new request below.",
      );
    });

    followUpSection.subsection("Files", (subsection) => {
      subsection.text(
        filesKept
          ? "The files it wrote are still in your workspace. Check any you rely on before building on them."
          : "None of the files it wrote are in your workspace. Make again whatever you need of them.",
      );
    });
  });

  return renderer.render();
};

const isUnanswered = (message: ModelMessage | undefined) =>
  message?.role === "assistant" &&
  typeof message.content !== "string" &&
  message.content.some((part) => part.type === "tool-call");

export const followUpSession = (
  earlier: EarlierConversation,
  prompt: UserContent,
  options: FollowUpOptions,
): ModelMessage[] => {
  // INVARIANT: a conversation saved after a step pairs each tool call with its result, unless it stopped on
  // a call no tool answered, which a provider refuses, so that call is dropped.
  const messages = isUnanswered(earlier.messages.at(-1))
    ? earlier.messages.slice(0, -1)
    : earlier.messages;

  const note = followUpNote(earlier, options);

  return [
    ...messages.map(withoutBreakpoint),
    {
      role: "user",
      content:
        typeof prompt === "string"
          ? `${note}\n\n${prompt}`
          : [{ type: "text", text: note }, ...prompt],
    },
  ];
};
