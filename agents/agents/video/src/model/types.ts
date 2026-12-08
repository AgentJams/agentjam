import {
  modelChoiceSchema as sharedModelChoiceSchema,
  type SupportedModel,
} from "@agentjam/lib-models";
import type { VideoModels } from "../explainer/types.js";
import { DEFAULT_MODEL } from "./constants.js";

export type VideoModelsFactory = (model: SupportedModel) => VideoModels;

export const modelChoiceSchema = sharedModelChoiceSchema(
  DEFAULT_MODEL,
  "The model that writes the script or directs the edit, builds the scenes or shots, and reviews the video",
);
