import {
  DUPLICATE_KEY_ERROR_CODE,
  INDEX_ALREADY_EXISTS_CODE,
} from "./constants.js";
import type { SearchIndex } from "./types.js";

const hasErrorCode = (error: unknown, code: number) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  error.code === code;

export const isDuplicateKeyError = (error: unknown) =>
  hasErrorCode(error, DUPLICATE_KEY_ERROR_CODE);

export const isIndexAlreadyExists = (error: unknown) =>
  hasErrorCode(error, INDEX_ALREADY_EXISTS_CODE);

export const needsRebuild = ({ type }: SearchIndex, error: unknown) =>
  // WARNING: Atlas Local validates every update as a full-text index, so it rejects a vector definition for lacking mappings.
  type === "vectorSearch" &&
  error instanceof Error &&
  error.message.includes('"mappings" is required');

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";

export const isSuperset = (actual: unknown, expected: unknown): boolean => {
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => isSuperset(actual[index], item))
    );
  }

  if (isObject(expected)) {
    return (
      isObject(actual) &&
      Object.entries(expected).every(([key, value]) =>
        isSuperset(actual[key], value),
      )
    );
  }

  return actual === expected;
};
