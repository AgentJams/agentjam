import {
  SEARCH_DATADOG_LOGS_SKILL_NAME,
  SEARCH_POSTHOG_LOGS_SKILL_NAME,
  SEARCH_SPLUNK_LOGS_SKILL_NAME,
} from "../agent/constants.js";
import type { LogProvider } from "./types.js";

export const MAX_LOG_LIMIT = 1_000;

export const TRACE_ID_PATTERN = /^[0-9a-fA-F-]{1,64}$/;

export const POSTHOG_PROJECT_ID_PATTERN = /^\d+$/;

export const SPLUNK_INDEX_PATTERN = /^[\w-]+$/;

export const LOGS_FILE_NAME = "logs.json";

export const LOGS_ARTIFACT_KEY = "logs";

export const SEARCH_LOGS_SKILL_NAMES: Record<LogProvider, string> = {
  splunk: SEARCH_SPLUNK_LOGS_SKILL_NAME,
  posthog: SEARCH_POSTHOG_LOGS_SKILL_NAME,
  datadog: SEARCH_DATADOG_LOGS_SKILL_NAME,
};

export const POSTHOG_EMPTY_TRACE_ID = /^0+$/;

export const SPLUNK_SEARCH_PATH = "/services/search/jobs";

export const SPLUNK_COMMAND_CHARACTERS = /[|[\]`]/;

export const SPLUNK_QUOTED_STRING = /"(?:[^"\\]|\\.)*"/g;

export const SPLUNK_INTERNAL_FIELD_PREFIX = "_";

export const SPLUNK_LEVEL_FIELDS = ["log_level", "level", "severity"];
