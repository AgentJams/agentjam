import { z } from "zod";
import {
  HEADER_PATTERN,
  HOSTNAME_PATTERN,
  PREFIX_PATTERN,
  RESERVED_SECRET_HEADERS,
  RESERVED_SECRET_HOSTS,
  type MANAGE_ACTIONS,
} from "./constants.js";

export const secretLocationSchema = z.object({
  host: z
    .string()
    .trim()
    .toLowerCase()
    .regex(HOSTNAME_PATTERN, {
      message:
        "The host must be an exact hostname, such as npm.pkg.github.com.",
    })
    .refine((host) => !RESERVED_SECRET_HOSTS.includes(host), {
      message: "GitHub's and the model providers' hosts can't get secrets.",
    }),
  header: z
    .string()
    .trim()
    .toLowerCase()
    .regex(HEADER_PATTERN, {
      message: "The header must be a header name, such as authorization.",
    })
    .refine((header) => !RESERVED_SECRET_HEADERS.includes(header), {
      message: "That header can't carry a secret.",
    })
    .default("authorization"),
  prefix: z
    .string()
    .regex(PREFIX_PATTERN, {
      message:
        "The prefix must be printable text on one line, up to 32 characters.",
    })
    .default(""),
});

export interface SecretScope {
  principal: string;
  repositoryId: number;
  repository: string;
}

export interface SecretLocation {
  host: string;
  header: string;
}

export interface SecretTarget extends SecretScope, SecretLocation {}

export interface SandboxSecret extends SecretLocation {
  prefix: string;
  secretName: string;
}

export interface StoredSecret extends SecretLocation {
  enteredBy: string;
  updatedAt: Date;
}

export interface SecretLinkRequest extends SecretScope {
  githubUserId: number;
}

export interface IssuedSecretLink {
  id: string;
  url: string;
  expiresAt: Date;
}

export interface ManagementSession {
  finished: boolean;
  added: string[];
  deleted: string[];
}

export type ManageAction = (typeof MANAGE_ACTIONS)[number];

/** What the last button pressed on the management page did, shown above its list. */
export interface PageNotice {
  tone: "success" | "error";
  text: string;
}

export interface PageContent {
  title: string;
  description: string;
  body?: string;
  footer?: string;
}

export interface SecretPage {
  status: number;
  html: string;
  headers?: Record<string, string>;
}
