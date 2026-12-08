import {
  ModelServices as SharedModelServices,
  type SupportedModel,
} from "@agentjam/lib-models";
import type { VideoModels } from "../explainer/types.js";

class Services {
  public videoModels(model: SupportedModel): VideoModels {
    const languageModel = SharedModelServices.languageModel(model);

    return {
      script: languageModel,
      animation: languageModel,
      review: languageModel,
      objectOutput: SharedModelServices.objectOutput(model),
    };
  }
}

export const ModelServices = new Services();
