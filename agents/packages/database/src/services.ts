import { getModelForClass } from "@typegoose/typegoose";
import mongoose from "mongoose";
import type {
  ConnectOptions,
  IndexedModel,
  Model,
  ModelClass,
  ModelOptions,
  SearchIndex,
  SearchIndexedModel,
} from "./types.js";
import { isIndexAlreadyExists, isSuperset, needsRebuild } from "./utils.js";

/**
 * An agent's own MongoDB connection, with the Typegoose models bound to it. Each agent creates one, so agents
 * sharing a process, such as in the end-to-end tests, each read and write their own database.
 */
export class Database {
  public readonly connection = mongoose.createConnection();

  private readonly models: IndexedModel[] = [];

  private readonly searchIndexed: {
    model: SearchIndexedModel;
    indexes: SearchIndex[];
  }[] = [];

  public model<T extends ModelClass>(
    schema: T,
    { searchIndexes = [] }: ModelOptions = {},
  ): Model<T> {
    const model = getModelForClass(schema, {
      existingConnection: this.connection,
      // WARNING: Typegoose caches models by class name across the process, so without this, agents sharing a process
      // would share one model, bound to whichever agent's connection compiled it first.
      options: { disableCaching: true },
    });

    this.models.push(model);

    if (searchIndexes.length > 0) {
      this.searchIndexed.push({ model, indexes: searchIndexes });
    }

    return model;
  }

  public async connect(
    uri: string,
    { searchIndexes = true }: ConnectOptions = {},
  ) {
    await this.connection.openUri(uri);
    // WARNING: syncs the indexes of only the models compiled so far, so compile every model before connecting.
    await Promise.all(this.models.map((model) => model.syncIndexes()));

    if (searchIndexes) {
      await Promise.all(
        this.searchIndexed.map(({ model, indexes }) =>
          this.syncSearchIndexes(model, indexes),
        ),
      );
    }
  }

  public async disconnect() {
    await this.connection.close();
  }

  private async syncSearchIndexes(
    model: SearchIndexedModel,
    indexes: SearchIndex[],
  ) {
    await model.createCollection();

    const listed = await model.listSearchIndexes();
    const existing = new Map(listed.map((index) => [index.name, index]));

    await Promise.all(
      indexes.map(async (index) => {
        const current = existing.get(index.name);

        if (!current) return this.createSearchIndex(model, index);

        // WARNING: Atlas stores a definition with its defaults filled in, so an index is current when it holds ours.
        if (!isSuperset(current.latestDefinition, index.definition)) {
          await this.updateSearchIndex(model, index);
        }
      }),
    );
  }

  private async createSearchIndex(
    model: SearchIndexedModel,
    index: SearchIndex,
  ) {
    try {
      await model.createSearchIndex(index);
    } catch (error) {
      if (!isIndexAlreadyExists(error)) throw error;
    }
  }

  private async updateSearchIndex(
    model: SearchIndexedModel,
    index: SearchIndex,
  ) {
    try {
      await model.updateSearchIndex(index.name, index.definition);
    } catch (error) {
      if (!needsRebuild(index, error)) throw error;

      await model.dropSearchIndex(index.name);
      await this.createSearchIndex(model, index);
    }
  }
}
