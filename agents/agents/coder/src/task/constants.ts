import { ACCEPTANCE_FILE, LEDGER_FILE } from "@agentjam/lib-harness";
import { SANDBOX_HOME } from "../sandbox/constants.js";

export const TASK_DIRECTORY = `${SANDBOX_HOME}/task`;

export const TASK_INFO_FILE_PATH = `${TASK_DIRECTORY}/task.json`;

export const REQUEST_FILE_PATH = `${TASK_DIRECTORY}/request.md`;

export const ATTACHMENTS_DIRECTORY = `${TASK_DIRECTORY}/attachments`;

export const PREVIOUS_DIRECTORY = `${TASK_DIRECTORY}/previous`;

export const PREVIOUS_REQUEST_NAME = "request.md";

export const PREVIOUS_ATTACHMENTS_NAME = "attachments";

export const EVIDENCE_ATTACHMENT_NAME = "evidence.zip";

export const EVIDENCE_DIRECTORY = `${TASK_DIRECTORY}/evidence`;

export const LEDGER_ATTACHMENT_NAME = LEDGER_FILE;

export const LEDGER_FILE_PATH = `${TASK_DIRECTORY}/${LEDGER_FILE}`;

export const ACCEPTANCE_FILE_PATH = `${TASK_DIRECTORY}/${ACCEPTANCE_FILE}`;

export const GATE_FILE_PATH = `${TASK_DIRECTORY}/gate.json`;

export const CHECKS_FILE_PATH = `${TASK_DIRECTORY}/checks.json`;

export const PROVE_FILE_PATH = `${TASK_DIRECTORY}/prove.json`;

export const SCAN_FILE_PATH = `${TASK_DIRECTORY}/scan.json`;

export const SHOTS_DIRECTORY = `${TASK_DIRECTORY}/shots`;

export const SCREENSHOT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,119}\.png$/;

export const SCREENSHOT_ROLE_PATTERN = /^(?:(.+)-)?(before|after)\.png$/;

export const MAX_SCREENSHOTS = 8;

export const MAX_SCREENSHOT_MEBIBYTES = 4;

export const MAX_SCREENSHOT_BYTES = MAX_SCREENSHOT_MEBIBYTES * 1024 * 1024;

export const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export const RECORDINGS_DIRECTORY = `${TASK_DIRECTORY}/recordings`;

export const RECORDING_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,119}\.webm$/;

export const MAX_RECORDINGS = 2;

export const MAX_RECORDING_MEBIBYTES = 200;

export const MAX_RECORDING_BYTES = MAX_RECORDING_MEBIBYTES * 1024 * 1024;

export const WEBM_SIGNATURE = [0x1a, 0x45, 0xdf, 0xa3];

export const WEBM_FLAW = "it couldn't be read as a WebM video";

export const MAX_LEDGER_BYTES = 1024 * 1024;

export const CI_DIRECTORY = `${TASK_DIRECTORY}/ci`;

export const CI_FAILURES_FILE_PATH = `${CI_DIRECTORY}/failures.json`;

export const REVIEW_DIRECTORY = `${TASK_DIRECTORY}/review`;

export const REVIEW_THREADS_FILE_PATH = `${REVIEW_DIRECTORY}/threads.json`;

export const FALLBACK_FILE_NAME = "attachment";

export const CHANGES_FILE_PATH = `${TASK_DIRECTORY}/changes.md`;

export const CHANGES_DIRECTORY = `${TASK_DIRECTORY}/changes`;

export const INCOMING_CHANGES_DIRECTORY = `${CHANGES_DIRECTORY}/incoming`;

export const PENDING_CHANGES_DIRECTORY = `${CHANGES_DIRECTORY}/pending`;

export const DELIVERED_CHANGES_DIRECTORY = `${CHANGES_DIRECTORY}/delivered`;

export const FALLBACK_ARTIFACT_NAME = "artifact.txt";
