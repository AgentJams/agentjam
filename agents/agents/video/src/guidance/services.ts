import { truncate } from "@agentjam/lib-utils";
import type { Attachment } from "@agentjam/sdk";
import { MAX_GUIDANCE_TEXT_CHARS } from "./constants.js";
import type { GuidanceDocument } from "./types.js";
import { isPdf } from "./utils.js";

class Services {
  public read(files: Attachment[]): Promise<GuidanceDocument[]> {
    return Promise.all(
      files.map(async (file): Promise<GuidanceDocument> =>
        isPdf(file)
          ? { kind: "pdf", name: file.name, data: await file.bytes() }
          : {
              kind: "text",
              name: file.name,
              text: truncate(await file.text(), MAX_GUIDANCE_TEXT_CHARS),
            },
      ),
    );
  }
}

export const GuidanceServices = new Services();
