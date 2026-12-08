import { RepositorySecretModel, SecretLinkModel } from "./models.js";
import type {
  SandboxSecret,
  SecretLinkRequest,
  SecretTarget,
  StoredSecret,
} from "./types.js";

const pending = () => ({
  usedAt: { $exists: false },
  expiresAt: { $gt: new Date() },
});

class Commands {
  public async createLink(
    request: SecretLinkRequest,
    tokenHash: string,
    expiresAt: Date,
  ) {
    const { _id } = await SecretLinkModel.create({
      ...request,
      tokenHash,
      expiresAt,
    });

    return _id.toString();
  }

  public startSignIn(tokenHash: string, stateHash: string) {
    return SecretLinkModel.findOneAndUpdate(
      { tokenHash, ...pending() },
      { $set: { stateHash } },
    ).lean();
  }

  public findSigningIn(stateHash: string) {
    return SecretLinkModel.findOne({ stateHash, ...pending() }).lean();
  }

  public finishSignIn(stateHash: string, nonceHash: string, login: string) {
    return SecretLinkModel.findOneAndUpdate(
      { stateHash, ...pending() },
      { $set: { nonceHash, signedInAs: login }, $unset: { stateHash: "" } },
    ).lean();
  }

  public rotateNonce(nonceHash: string, nextNonceHash: string) {
    return SecretLinkModel.findOneAndUpdate(
      { nonceHash, ...pending() },
      { $set: { nonceHash: nextNonceHash } },
    ).lean();
  }

  public finishManaging(nonceHash: string) {
    return SecretLinkModel.findOneAndUpdate(
      { nonceHash, ...pending() },
      { $set: { usedAt: new Date() }, $unset: { nonceHash: "" } },
      { returnDocument: "after" },
    ).lean();
  }

  public recordDeleted(linkId: string, deleted: string[]) {
    return SecretLinkModel.updateOne(
      { _id: linkId },
      { $push: { deleted: { $each: deleted } } },
    );
  }

  public recordAdded(linkId: string, added: string) {
    return SecretLinkModel.updateOne({ _id: linkId }, { $addToSet: { added } });
  }

  public findLink(linkId: string) {
    return SecretLinkModel.findById(linkId).lean();
  }

  public saveSecret(
    target: SecretTarget,
    prefix: string,
    secretName: string,
    enteredBy: string,
  ) {
    const { principal, repositoryId, host, header } = target;

    return RepositorySecretModel.updateOne(
      { principal, repositoryId, host, header },
      { $set: { ...target, prefix, secretName, enteredBy } },
      { upsert: true },
    );
  }

  public async forRepository(
    principal: string,
    repositoryId: number,
  ): Promise<SandboxSecret[]> {
    const secrets = await RepositorySecretModel.find({
      principal,
      repositoryId,
    }).lean();

    return secrets.map(({ host, header, prefix, secretName }) => ({
      host,
      header,
      prefix,
      secretName,
    }));
  }

  public async listForRepository(
    principal: string,
    repositoryId: number,
  ): Promise<StoredSecret[]> {
    const secrets = await RepositorySecretModel.find({
      principal,
      repositoryId,
    })
      .sort({ host: 1, header: 1 })
      .lean();

    return secrets.map(({ host, header, enteredBy, updatedAt }) => ({
      host,
      header,
      enteredBy,
      updatedAt: updatedAt ?? new Date(0),
    }));
  }

  public async removeForRepository(principal: string, repositoryId: number) {
    const secrets = await RepositorySecretModel.find({
      principal,
      repositoryId,
    }).lean();

    await RepositorySecretModel.deleteMany({
      _id: { $in: secrets.map(({ _id }) => _id) },
    });

    return secrets;
  }

  public exists({ principal, repositoryId, host, header }: SecretTarget) {
    return RepositorySecretModel.exists({
      principal,
      repositoryId,
      host,
      header,
    });
  }

  public countForRepository(principal: string, repositoryId: number) {
    return RepositorySecretModel.countDocuments({ principal, repositoryId });
  }

  public removeSecret({ principal, repositoryId, host, header }: SecretTarget) {
    return RepositorySecretModel.findOneAndDelete({
      principal,
      repositoryId,
      host,
      header,
    }).lean();
  }

  public async secretNamesForPrincipal(principal: string) {
    const secrets = await RepositorySecretModel.find({ principal }).lean();

    return secrets.map(({ secretName }) => secretName);
  }

  public removeForPrincipal(principal: string) {
    return RepositorySecretModel.deleteMany({ principal });
  }
}

export const SecretCommands = new Commands();
