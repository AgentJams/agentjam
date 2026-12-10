import type { Types } from "mongoose";
import {
  ALERT_REPEAT_STATUSES,
  DUPLICATE_CANDIDATE_STATUSES,
  INCIDENT_ID_PATTERN,
} from "./constants.js";
import { IncidentModel } from "./models.js";
import type {
  IncidentRecord,
  IncidentReport,
  IncidentStatus,
  IncidentUpdate,
} from "./types.js";

class Commands {
  public findBySourceKey(
    principal: string,
    sourceKey: string,
  ): Promise<IncidentRecord | null> {
    return IncidentModel.findOne({ principal, sourceKeys: sourceKey }).lean();
  }

  public async create({
    principal,
    repository,
    source,
    sourceKey,
    title,
    fingerprint,
    errorType,
    alertKey,
  }: IncidentReport): Promise<IncidentRecord> {
    const incident = await IncidentModel.create({
      principal,
      repository,
      source,
      sourceKeys: [sourceKey],
      title,
      status: "investigating",
      lastReportedAt: new Date(),
      ...(fingerprint === undefined ? {} : { fingerprint }),
      ...(errorType === undefined ? {} : { errorType }),
      ...(alertKey === undefined ? {} : { alertKey }),
    });

    return incident.toObject();
  }

  public findByAlertKey(
    principal: string,
    repository: string,
    alertKey: string,
    since: Date,
  ): Promise<IncidentRecord | null> {
    return IncidentModel.findOne({
      principal,
      repository,
      alertKey,
      status: { $in: ALERT_REPEAT_STATUSES },
      updatedAt: { $gte: since },
    })
      .sort({ updatedAt: -1 })
      .lean();
  }

  public findByFingerprint(
    principal: string,
    repository: string,
    fingerprint: string,
    since: Date,
  ): Promise<IncidentRecord | null> {
    return IncidentModel.findOne({
      principal,
      repository,
      fingerprint,
      status: { $in: DUPLICATE_CANDIDATE_STATUSES },
      updatedAt: { $gte: since },
    })
      .sort({ updatedAt: -1 })
      .lean();
  }

  public listDuplicateCandidates(
    principal: string,
    repository: string,
    since: Date,
    limit: number,
  ): Promise<IncidentRecord[]> {
    return IncidentModel.find({
      principal,
      repository,
      status: { $in: DUPLICATE_CANDIDATE_STATUSES },
      updatedAt: { $gte: since },
    })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();
  }

  public addOccurrence(
    id: Types.ObjectId,
    sourceKey: string,
  ): Promise<IncidentRecord> {
    return IncidentModel.findByIdAndUpdate(
      id,
      {
        $addToSet: { sourceKeys: sourceKey },
        $inc: { occurrences: 1 },
        $set: { lastReportedAt: new Date() },
      },
      { returnDocument: "after" },
    )
      .orFail()
      .lean();
  }

  public findByReference(
    principal: string,
    repository: string,
    reference: string | undefined,
  ): Promise<IncidentRecord | null> {
    const named =
      reference === undefined
        ? {}
        : {
            $or: [
              ...(INCIDENT_ID_PATTERN.test(reference)
                ? [{ _id: reference }]
                : []),
              { issueUrl: reference },
              { pullRequestUrl: reference },
              { observabilityPullRequestUrl: reference },
              { sourceKeys: reference },
            ],
          };

    return IncidentModel.findOne({ principal, repository, ...named })
      .sort({ updatedAt: -1 })
      .lean();
  }

  public listByStatus(
    principal: string,
    repository: string,
    statuses: IncidentStatus[],
  ): Promise<IncidentRecord[]> {
    return IncidentModel.find({
      principal,
      repository,
      status: { $in: statuses },
    })
      .sort({ updatedAt: 1 })
      .lean();
  }

  public listUpdatedSince(
    principal: string,
    repository: string | undefined,
    since: Date,
  ): Promise<IncidentRecord[]> {
    return IncidentModel.find({
      principal,
      ...(repository === undefined ? {} : { repository }),
      updatedAt: { $gte: since },
    })
      .sort({ createdAt: 1 })
      .lean();
  }

  public markReported(id: Types.ObjectId): Promise<IncidentRecord> {
    // INVARIANT: a report that repeats one already filed is still a sighting of the problem, which
    // is how a fix that didn't hold shows.
    return this.update(id, { lastReportedAt: new Date() });
  }

  public abandonFix(id: Types.ObjectId): Promise<IncidentRecord> {
    return IncidentModel.findByIdAndUpdate(
      id,
      { $set: { status: "unfixed" }, $unset: { pullRequestUrl: true } },
      { returnDocument: "after" },
    )
      .orFail()
      .lean();
  }

  public reopen(id: Types.ObjectId): Promise<IncidentRecord> {
    return IncidentModel.findByIdAndUpdate(
      id,
      { $set: { status: "investigating" }, $unset: { failure: true } },
      { returnDocument: "after" },
    )
      .orFail()
      .lean();
  }

  public update(
    id: Types.ObjectId,
    update: IncidentUpdate,
  ): Promise<IncidentRecord> {
    return IncidentModel.findByIdAndUpdate(
      id,
      { $set: update },
      { returnDocument: "after" },
    )
      .orFail()
      .lean();
  }
}

export const IncidentCommands = new Commands();
