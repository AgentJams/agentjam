import type { SupportedModel } from "@agentjam/lib-models";
import type { CheckpointLevel } from "../checkpoint/types.js";
import { SHOT_ID } from "../shot/constants.js";

export const MAX_DIRECTOR_STEPS = 120;
export const MAX_DIRECTOR_NUDGES = 2;
export const MAX_FINISH_REFUSALS = 3;
export const MAX_SPOKEN_LINES = 12;
export const MAX_SPOKEN_LINE_CHARS = 400;

// INVARIANT: an edit of footage up to BUDGET_FOOTAGE_SECONDS long aims to take TARGET_MS and stops at
// CEILING_MS. Longer footage gets EXTRA_MS_PER_FOOTAGE_SECOND more of each, up to MAX_CEILING_MS, which
// leaves the sandbox time to deliver before SANDBOX_TIMEOUT_MS.
export const TARGET_MS = 20 * 60_000;
export const CEILING_MS = 30 * 60_000;
export const BUDGET_FOOTAGE_SECONDS = 120;
export const EXTRA_MS_PER_FOOTAGE_SECOND = 4000;
export const MAX_CEILING_MS = 45 * 60_000;
export const MAX_STUDIO_COST_CENTS = 2500;

// WARNING: this is the model MAX_STUDIO_COST_CENTS was written for, the default when it was set, and
// not the default itself, so changing DEFAULT_MODEL leaves an edit's budget where it is.
export const STUDIO_COST_PRICED_AT: SupportedModel = "claude-opus-5-5";

// INVARIANT: how often the director may stop to ask the requester, by the checkpoints they chose.
export const MAX_ASKS: Record<CheckpointLevel, number> = {
  none: 0,
  key: 1,
  all: 3,
};

export const MAX_ASK_FILES = 4;
export const MAX_QUESTION_CHARS = 2000;

export const SUBTITLES_TYPE = "application/x-subrip";

export const ASK_FILE_TYPES: Record<string, string> = {
  md: "text/markdown",
  txt: "text/plain",
  srt: SUBTITLES_TYPE,
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  mp4: "video/mp4",
};

export const MESSAGE_ROLES = ["system", "user", "assistant", "tool"];

export const INGEST_TIMEOUT_MS = 15 * 60_000;
export const UNPACK_TIMEOUT_MS = 20 * 60_000;
export const PACK_TIMEOUT_MS = 5 * 60_000;
export const ASSEMBLE_TIMEOUT_MS = 15 * 60_000;
export const GATE_TIMEOUT_MS = 5 * 60_000;

export const UPLOAD_FILE = "uploads/source";
export const PACK_UPLOAD_FILE = "uploads/edit-project.zip";

// INVARIANT: a session saved here is outside the project, so it never travels in a pack.
export const SESSION_FILE = "edit/studio.json";
export const SESSION_DRAFT_FILE = "edit/studio.draft.json";
export const BASE_FILE = "edit/base.json";
export const BRIEF_FILE = "project/brief.json";
export const TOKENS_FILE = "project/tokens.css";
export const STORYBOARD_FILE = "project/storyboard.md";
export const STORYBOARD_ARTIFACT = "storyboard.md";
export const FINAL_FILE = "project/out/final.mp4";
export const GATE_FILE = "project/out/gate.json";
export const ASSEMBLY_FILE = "project/out/assembly.json";
export const CAPTIONS_FILE = "project/out/captions.srt";
export const DIRECTOR_LOG_FILE = "project/log/director.json";

// INVARIANT: matches PACK in template/studio/project.py, where `vid pack` writes the project.
export const PACK_FILE = "project/out/edit-project.zip";
export const EDIT_PROJECT_FILE = "edit-project.zip";
export const EDITED_FILE = "edited.mp4";
export const MEDIA_DIR = "media";
export const REFERENCE_DIR = "reference";
export const VOICE_DIR = `${MEDIA_DIR}/voice`;
export const VOICE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

// INVARIANT: matches CLIPS_DIR in template/studio/clips.py, relative to the project, and clips.py names
// clips by SHOT_ID, so a clip's name is safe in a path and a command.
export const CLIPS_DIR = "out/clips";
export const CLIP_NAME = SHOT_ID;
