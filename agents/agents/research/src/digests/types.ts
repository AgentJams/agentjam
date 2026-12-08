import type { RemoteFile } from "@agentjam/sdk";

/** The run a digest goes on from: the project it packed, and when it began. */
export interface LastRun {
  pack: RemoteFile;
  at: Date;
}

/** The brief a digest reports changes since, as the host read it, and when the run that wrote it began. */
export interface PreviousBrief {
  text: string;
  at: Date;
}
