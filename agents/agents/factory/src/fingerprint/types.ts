export type FrameKind =
  "python" | "dotnet" | "call" | "bare" | "ruby" | "php" | "go";

export interface StackFrame {
  kind: FrameKind;
  /** The frame as the hash covers it: its function and its file's name, without lines or directories. */
  frame: string;
  library: boolean;
}

/** A stack trace's hash, the error's type, and the frames the hash covers, nearest the throw first. */
export interface StackFingerprint {
  fingerprint: string;
  type: string;
  frames: string[];
}
