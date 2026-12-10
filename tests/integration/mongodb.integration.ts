import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIntegrationMongo, databaseName, replicaMember, replicaSet } from "./isolatedMongo.js";

type Probe = { _id: string; key: string; version: number };

const timeout = 4_000;
const writeConcern = { w: "majority", journal: true } as const;
const transactionOptions = { readConcern: { level: "snapshot" }, writeConcern, readPreference: "primary" } as const;

const linearizable = { readConcern: { level: "linearizable" }, readPreference: "primary", maxTimeMS: timeout } as const;

const { client, database, connect } = createIntegrationMongo();
const runId = randomUUID().replaceAll("-", "");
const first = database.collection<Probe>(`probe_${runId}_first`);
const second = database.collection<Probe>(`probe_${runId}_second`);
const created: string[] = [];

beforeAll(async () => {
  await connect();
  for (const collection of [first, second]) {
    await database.createCollection(collection.collectionName);
    created.push(collection.collectionName);
  }
  await first.createIndex({ key: 1 }, { unique: true });
});

afterAll(async () => {
  try {
    const results = await Promise.allSettled(created.map(name => database.dropCollection(name)));
    if (results.some(result => result.status === "rejected")) {
      throw new Error("No se pudieron limpiar todas las colecciones de esta ejecución.");
    }
  } finally {
    await client.close();
  }
});

describe("MongoDB real para la infraestructura de sesiones", () => {
  it("utiliza una base aislada y un replica set de un nodo con journal para mayoría", async () => {
    const { config } = await database.admin().command({ replSetGetConfig: 1 });
    expect(database.databaseName).toBe(databaseName);
    expect(config).toMatchObject({ _id: replicaSet, writeConcernMajorityJournalDefault: true });
    expect(config.members).toMatchObject([{ host: replicaMember }]);
  });

  it("confirma una transacción sobre dos colecciones y las lecturas linearizable ven el commit", async () => {
    const payload = { _id: "committed", key: "committed", version: 1 };
    await client.withSession(async session => {
      await session.withTransaction(async () => {
        await first.insertOne(payload, { session });
        await second.insertOne(payload, { session });
      }, transactionOptions);
    });

    await client.withSession({ causalConsistency: false }, async session => {
      expect(await first.findOne({ _id: payload._id }, { session, ...linearizable })).toEqual(payload);
      expect(await second.findOne({ _id: payload._id }, { session, ...linearizable })).toEqual(payload);
    });
  });

  it("aborta una transacción sin persistir cambios parciales", async () => {
    const payload = { _id: "aborted", key: "aborted", version: 1 };
    await client.withSession(async session => {
      session.startTransaction(transactionOptions);
      await first.insertOne(payload, { session });
      await second.insertOne(payload, { session });
      await session.abortTransaction();
    });
    expect(await first.findOne({ _id: payload._id })).toBeNull();
    expect(await second.findOne({ _id: payload._id })).toBeNull();
  });

  it("rechaza colisiones del índice único", async () => {
    await first.insertOne({ _id: "unique-first", key: "unique-key", version: 1 });
    await expect(first.insertOne({ _id: "unique-second", key: "unique-key", version: 1 })).rejects.toMatchObject({ code: 11000 });
    expect(await first.countDocuments({ key: "unique-key" })).toBe(1);
  });

  it("acepta una actualización condicional solo sobre la versión vigente", async () => {
    const _id = "conditional";
    await first.insertOne({ _id, key: _id, version: 1 });
    const match = { _id, version: 1 };
    const update = { $inc: { version: 1 } };
    expect((await first.updateOne(match, update, { writeConcern })).modifiedCount).toBe(1);
    expect((await first.updateOne(match, update, { writeConcern })).matchedCount).toBe(0);
    expect(await first.findOne({ _id }, linearizable)).toMatchObject({ version: 2 });
  });

  it("rechaza la escritura de una transacción con snapshot anterior a un commit concurrente", async () => {
    const _id = "write-conflict";
    await first.insertOne({ _id, key: _id, version: 1 });
    await client.withSession(async stale => {
      stale.startTransaction(transactionOptions);
      expect(await first.findOne({ _id }, { session: stale })).toMatchObject({ version: 1 });

      await client.withSession(async current => {
        await current.withTransaction(async () => {
          expect((await first.updateOne({ _id, version: 1 }, { $set: { version: 2 } }, { session: current })).modifiedCount).toBe(1);
        }, transactionOptions);
      });

      await expect(first.updateOne({ _id }, { $set: { version: 3 } }, { session: stale })).rejects.toMatchObject({ code: 112 });
    });
    expect(await first.findOne({ _id }, linearizable)).toMatchObject({ version: 2 });
  });
});
