import { anyOfConnections } from "@agentjam/sdk";
import { googleConnection } from "@agentjam/sdk/google";
import { microsoftConnection } from "@agentjam/sdk/microsoft";
import {
  EMAIL_CONNECTION_PROVIDER,
  GMAIL_SCOPES,
  OUTLOOK_SCOPES,
} from "../auth/constants.js";
import { accountInputSchema } from "../auth/types.js";
import type { MailProvider } from "../mail/types.js";

export const googleOAuth = googleConnection({ scopes: GMAIL_SCOPES });

export const microsoftOAuth = microsoftConnection({ scopes: OUTLOOK_SCOPES });

export const emailConnection = anyOfConnections<MailProvider>({
  provider: EMAIL_CONNECTION_PROVIDER,
  label: "email account",
  options: {
    gmail: { connection: googleOAuth, label: "Gmail or Google Workspace" },
    outlook: { connection: microsoftOAuth, label: "Outlook or Microsoft 365" },
  },
  select: ({ input }) => accountInputSchema.safeParse(input).data?.account,
});
