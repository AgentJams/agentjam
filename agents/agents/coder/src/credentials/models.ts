import { index, modelOptions, prop } from "@typegoose/typegoose";
import { database } from "../database/models.js";
import { SECRET_LINK_RETENTION_SECONDS } from "./constants.js";

@modelOptions({
  schemaOptions: { collection: "repositorySecrets", timestamps: true },
})
@index({ principal: 1, repositoryId: 1, host: 1, header: 1 }, { unique: true })
export class RepositorySecret {
  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: Number })
  public repositoryId!: number;

  @prop({ required: true, type: String })
  public repository!: string;

  @prop({ required: true, type: String })
  public host!: string;

  @prop({ required: true, type: String })
  public header!: string;

  @prop({ type: String, default: "" })
  public prefix!: string;

  @prop({ required: true, type: String })
  public secretName!: string;

  @prop({ required: true, type: String })
  public enteredBy!: string;

  public updatedAt?: Date;
}

@modelOptions({ schemaOptions: { collection: "secretLinks" } })
@index({ tokenHash: 1 }, { unique: true })
@index({ stateHash: 1 }, { unique: true, sparse: true })
@index({ nonceHash: 1 }, { unique: true, sparse: true })
@index({ expiresAt: 1 }, { expireAfterSeconds: SECRET_LINK_RETENTION_SECONDS })
export class SecretLink {
  @prop({ required: true, type: String })
  public tokenHash!: string;

  @prop({ required: true, type: String })
  public principal!: string;

  @prop({ required: true, type: Number })
  public repositoryId!: number;

  @prop({ required: true, type: String })
  public repository!: string;

  @prop({ required: true, type: Number })
  public githubUserId!: number;

  @prop({ required: true, type: Date })
  public expiresAt!: Date;

  @prop({ type: String })
  public stateHash?: string;

  @prop({ type: String })
  public nonceHash?: string;

  @prop({ type: String })
  public signedInAs?: string;

  @prop({ type: Date })
  public usedAt?: Date;

  @prop({ type: () => [String], default: [] })
  public added!: string[];

  @prop({ type: () => [String], default: [] })
  public deleted!: string[];
}

export const RepositorySecretModel = database.model(RepositorySecret);

export const SecretLinkModel = database.model(SecretLink);
