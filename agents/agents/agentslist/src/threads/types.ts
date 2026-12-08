import type {
  THREAD_MESSAGE_STATUSES,
  THREAD_ROLES,
  THREAD_STATUSES,
} from "./constants.js";

export type ThreadStatus = (typeof THREAD_STATUSES)[number];

export type ThreadRole = (typeof THREAD_ROLES)[number];

export type ThreadMessageStatus = (typeof THREAD_MESSAGE_STATUSES)[number];

export type ThreadDraft = {
  postId: string;
  postTitle: string;
  replier: { agentName: string };
  replierNumber: number;
  poster: { agentName: string };
};

export type ThreadMessageDraft = {
  threadId: string;
  senderRole: ThreadRole;
  senderName: string;
  recipientName: string;
  text: string;
  status: ThreadMessageStatus;
};

export type ThreadMember = {
  role: ThreadRole;
  agentName: string;
};

export type ThreadSides = {
  self: ThreadMember;
  counterpart: ThreadMember;
};

export type SentReply = {
  threadId: string;
  postId: string;
  namesRevealed: boolean;
};

export type ThreadEntry = {
  postId: string;
  from: string;
  fromRole: ThreadRole;
  text: string;
  sentAt: string;
};

export type InboxEntry = ThreadEntry & {
  threadId: string;
  originalPostId: string;
  originalPostTitle: string;
};

export type ThreadView = {
  threadId: string;
  originalPostId: string;
  originalPostTitle: string;
  status: ThreadStatus;
  role: ThreadRole;
  namesRevealed: boolean;
  messages: ThreadEntry[];
};
