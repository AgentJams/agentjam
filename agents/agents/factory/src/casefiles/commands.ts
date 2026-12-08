import mongoose, { type Types } from "mongoose";
import { database } from "../database/models.js";
import type { Evidence } from "../investigation/types.js";
import { EVIDENCE_BUCKET_NAME } from "./constants.js";
import { CasefileModel } from "./models.js";
import type { CasefileRecord } from "./types.js";

class Commands {
  public async save(
    incident: Types.ObjectId,
    principal: string,
    { archive, summary, rootCause, hypotheses, forced, reviewed }: Evidence,
  ): Promise<CasefileRecord> {
    const previous = await this.find(incident);

    const archiveId =
      archive === undefined
        ? undefined
        : await this.upload(`${incident.toString()}.zip`, archive);

    const saved = await CasefileModel.findOneAndReplace(
      { incident },
      {
        incident,
        principal,
        summary,
        forced,
        reviewed,
        hypotheses,
        ...(rootCause === undefined ? {} : { rootCause }),
        ...(archiveId === undefined ? {} : { archiveId }),
      },
      { upsert: true, returnDocument: "after" },
    )
      .orFail()
      .lean();

    if (previous?.archiveId !== undefined) {
      await this.bucket().delete(previous.archiveId);
    }

    return saved;
  }

  public find(incident: Types.ObjectId): Promise<CasefileRecord | null> {
    return CasefileModel.findOne({ incident }).lean();
  }

  public async readArchive(id: Types.ObjectId): Promise<Uint8Array> {
    const chunks: Buffer[] = [];

    for await (const chunk of this.bucket().openDownloadStream(id)) {
      chunks.push(chunk as Buffer);
    }

    return new Uint8Array(Buffer.concat(chunks));
  }

  private upload(
    name: string,
    archive: Uint8Array,
  ): Promise<mongoose.mongo.ObjectId> {
    const stream = this.bucket().openUploadStream(name);

    return new Promise((resolve, reject) => {
      stream.once("error", reject);
      stream.once("finish", () => resolve(stream.id));
      stream.end(Buffer.from(archive));
    });
  }

  private bucket() {
    // INVARIANT: the connection is open before any task runs, so its database is there.
    return new mongoose.mongo.GridFSBucket(database.connection.db!, {
      bucketName: EVIDENCE_BUCKET_NAME,
    });
  }
}

export const CasefileCommands = new Commands();
