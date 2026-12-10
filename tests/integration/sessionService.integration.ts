import { createHash, randomBytes, randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { SESSION_DURATION_MS, SessionModel } from "../../src/modules/auth/models/sessionModel.js";
import { UserModel } from "../../src/modules/auth/models/userModel.js";
import { SessionService } from "../../src/modules/auth/services/sessionService.js";
import { createIntegrationMongo } from "./isolatedMongo.js";

const { client, database, connect } = createIntegrationMongo();
const tag = randomUUID().replaceAll("-", "");
const userCollection = `session_users_${tag}`;
const sessionCollection = `session_records_${tag}`;
const created: string[] = [];
const connection = mongoose.createConnection();
const sessionSchema = SessionModel.schema.clone();
let beforeReplace: ((context: string, publicId: string) => Promise<void>) | undefined;
sessionSchema.pre("replaceOne", async function () {
  const replacement = this.getUpdate();
  const context = this.getFilter().browserContextHash;
  if (beforeReplace && typeof context === "string" && replacement && "publicId" in replacement &&
      typeof replacement.publicId === "string") await beforeReplace(context, replacement.publicId);
});

let users: typeof UserModel;
let sessions: typeof SessionModel;
let service: SessionService;
const writeConcern = { w: "majority", journal: true } as const;

beforeAll(async () => {
  await connect();
  for (const name of [userCollection, sessionCollection]) {
    await database.createCollection(name);
    created.push(name);
  }
  connection.setClient(client);
  connection.set("autoIndex", false);
  connection.set("autoCreate", false);
  users = connection.model("User", UserModel.schema, userCollection);
  sessions = connection.model("Session", sessionSchema, sessionCollection);
  service = new SessionService(sessions, users);
});

afterEach(() => {
  beforeReplace = undefined;
  vi.restoreAllMocks();
});

afterAll(async () => {
  try {
    const results = await Promise.allSettled(created.map(name => database.dropCollection(name)));
    if (results.some(result => result.status === "rejected")) throw new Error("No se pudieron limpiar las colecciones de sesiones de esta ejecución.");
  } finally {
    if (connection.readyState === 1) await connection.close();
    else await client.close();
  }
});

function context() {
  return randomBytes(32).toString("base64url");
}

function barrier() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

async function makeUser(legacy = false) {
  const identity = randomUUID();
  const values = { username: `test_${identity.slice(0, 8)}`, email: `${identity}@example.test`, password: "test-hash",
    role: "user" as const, isActive: true, tokenVersion: 1 };
  if (legacy) {
    const { insertedId } = await database.collection(userCollection).insertOne(values);
    return insertedId.toHexString();
  }
  const user = await users.create(values);
  expect(user.sessionPublicationCounter).toBe(0);
  return user._id.toHexString();
}

function publish(userId: string, browserContextHash = context(), credentialVersion = 1) {
  return service.publish({ userId, browserContextHash, credentialVersion });
}

function storedUser(userId: string) {
  return users.findById(userId).select("+sessionPublicationCounter").orFail().exec();
}

it("publica credenciales canónicas, guarda solo el hash y crea los índices exigidos", async () => {
  const userId = await makeUser();
  const browserContextHash = context();
  const session = await publish(userId, browserContextHash);
  expect(Buffer.from(session.publicId, "base64url")).toHaveLength(16);
  expect(Buffer.from(session.secret, "base64url")).toHaveLength(32);
  const raw = await database.collection(sessionCollection).findOne({ browserContextHash });
  expect(raw).toMatchObject({ publicId: session.publicId, credentialVersion: 1, expiresAt: session.expiresAt });
  expect(raw?.expiresAt.getTime() - raw?.createdAt.getTime()).toBe(SESSION_DURATION_MS);
  expect(raw?.secretHash.value()).toEqual(createHash("sha256").update(Buffer.from(session.secret, "base64url")).digest());
  expect(JSON.stringify(raw)).not.toContain(session.secret);
  expect((await sessions.findOne({ browserContextHash }).orFail()).secretHash).toBeUndefined();
  expect((await users.findById(userId).orFail()).sessionPublicationCounter).toBeUndefined();
  expect((await storedUser(userId)).sessionPublicationCounter).toBe(1);
  expect(await sessions.listIndexes()).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: { browserContextHash: 1 }, unique: true }),
    expect.objectContaining({ key: { publicId: 1 }, unique: true }),
    expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
  ]));
  expect(await service.validate({ browserContextHash, ...session })).toEqual({
    publicId: session.publicId, userId, role: "user", credentialVersion: 1, expiresAt: session.expiresAt,
  });
  expect(await service.validate({ browserContextHash, ...session, secret: context() })).toBeNull();
  expect(await service.validate({ browserContextHash: context(), ...session })).toBeNull();
  expect(await service.validate({ browserContextHash, ...session, publicId: randomBytes(16).toString("base64url") })).toBeNull();
  await users.updateOne({ _id: userId }, { $set: { role: "admin" } }, { writeConcern });
  expect(await service.validate({ browserContextHash, ...session })).toMatchObject({ role: "admin" });
});

it("inicializa el contador de un usuario anterior mediante el primer incremento", async () => {
  const userId = await makeUser(true);
  const raw = database.collection(userCollection);
  expect(await raw.findOne({ _id: new mongoose.Types.ObjectId(userId) })).not.toHaveProperty("sessionPublicationCounter");
  await publish(userId);
  expect(await raw.findOne({ _id: new mongoose.Types.ObjectId(userId) })).toMatchObject({ sessionPublicationCounter: 1, tokenVersion: 1 });
});

it("reemplaza solo el contexto vigente y un cierre antiguo no borra la sesión nueva", async () => {
  const userId = await makeUser();
  const browserContextHash = context();
  const otherContext = context();
  const old = await publish(userId, browserContextHash);
  const other = await publish(userId, otherContext);
  const latest = await publish(userId, browserContextHash);
  expect(latest.publicId).not.toBe(old.publicId);
  expect(latest.secret).not.toBe(old.secret);
  expect(await service.validate({ browserContextHash, ...old })).toBeNull();
  expect(await service.revoke({ browserContextHash, publicId: old.publicId, userId })).toBe(false);
  expect(await service.revoke({ browserContextHash, publicId: latest.publicId, userId: new mongoose.Types.ObjectId().toHexString() })).toBe(false);
  expect(await service.validate({ browserContextHash, ...latest })).toMatchObject({ userId });
  expect(await service.revoke({ browserContextHash, publicId: latest.publicId, userId })).toBe(true);
  expect(await service.validate({ browserContextHash, ...latest })).toBeNull();
  expect(await service.validate({ browserContextHash: otherContext, ...other })).toMatchObject({ userId });
});

it("rechaza una sesión vencida aunque el documento siga presente", async () => {
  const userId = await makeUser();
  const browserContextHash = context();
  const session = await publish(userId, browserContextHash);
  // Advance only the app clock so the real TTL monitor cannot delete this fixture.
  vi.spyOn(Date, "now").mockReturnValue(session.expiresAt.getTime());
  expect(await service.validate({ browserContextHash, ...session })).toBeNull();
  expect(await sessions.exists({ browserContextHash })).not.toBeNull();
});

it.each(["contraseña", "logout global", "desactivación y reactivación"] as const)(
  "una publicación con versión anterior falla después de %s y deja vigente la nueva", async revocation => {
    const userId = await makeUser();
    const browserContextHash = context();
    const original = await publish(userId, browserContextHash);
    const observed = await storedUser(userId);
    const continueOld = barrier();
    const oldAttempt = continueOld.ready.then(() => publish(userId, browserContextHash, observed.tokenVersion));
    const rejected = expect(oldAttempt).rejects.toMatchObject({ code: "STALE_CREDENTIALS" });

    try {
      const filter = { _id: userId, isActive: true, tokenVersion: 1 };
      if (revocation === "desactivación y reactivación") {
        await users.updateOne(filter, { $set: { isActive: false }, $inc: { tokenVersion: 1 } }, { writeConcern });
        await expect(publish(userId, browserContextHash, 2)).rejects.toMatchObject({ code: "STALE_CREDENTIALS" });
        expect(await service.validate({ browserContextHash, ...original })).toBeNull();
        await users.updateOne({ _id: userId, isActive: false }, { $set: { isActive: true } }, { writeConcern });
      } else if (revocation === "contraseña") {
        await users.updateOne(filter, { $set: { password: "changed-test-hash" }, $inc: { tokenVersion: 1 } }, { writeConcern });
      } else {
        await users.updateOne(filter, { $inc: { tokenVersion: 1 } }, { writeConcern });
      }
      expect(await service.validate({ browserContextHash, ...original })).toBeNull();
      if (revocation === "logout global") {
        expect(await service.revoke({ browserContextHash, publicId: original.publicId, userId })).toBe(true);
      }
      const latest = await publish(userId, browserContextHash, 2);
      continueOld.release();
      await rejected;
      expect(await service.validate({ browserContextHash, ...latest })).toMatchObject({ credentialVersion: 2 });
      expect((await storedUser(userId)).sessionPublicationCounter).toBe(2);
    } finally {
      continueOld.release();
      await rejected;
    }
  },
);

it("publica logins concurrentes de la misma cuenta y conserva un solo documento", async () => {
  const userId = await makeUser();
  const browserContextHash = context();
  const start = barrier();
  const pending = [1, 2].map(() => start.ready.then(() => publish(userId, browserContextHash)));
  start.release();
  const results = await Promise.all(pending);
  const valid = await Promise.all(results.map(session => service.validate({ browserContextHash, ...session })));
  expect(valid.filter(Boolean)).toHaveLength(1);
  expect(await sessions.countDocuments({ browserContextHash })).toBe(1);
  expect((await storedUser(userId)).sessionPublicationCounter).toBe(2);
});

it("ordena el primer upsert concurrente de cuentas distintas sin comparar sus versiones", async () => {
  const [firstUser, secondUser] = await Promise.all([makeUser(), makeUser()]);
  await users.updateOne({ _id: firstUser }, { $set: { tokenVersion: 8 } }, { writeConcern });
  const browserContextHash = context();
  const oldReady = barrier();
  const releaseOld = barrier();
  const candidateIds: string[] = [];
  beforeReplace = async (key, publicId) => {
    if (key !== browserContextHash || candidateIds.length && candidateIds[0] !== publicId) return;
    candidateIds.push(publicId);
    oldReady.release();
    await releaseOld.ready;
  };
  const held = publish(firstUser, browserContextHash, 8);
  try {
    await oldReady.ready;
    const firstCommit = await publish(secondUser, browserContextHash);
    releaseOld.release();
    const lastCommit = await held;
    expect(candidateIds.length).toBeGreaterThan(1);
    expect(new Set(candidateIds)).toEqual(new Set([lastCommit.publicId]));
    expect(await service.validate({ browserContextHash, ...firstCommit })).toBeNull();
    expect(await service.validate({ browserContextHash, ...lastCommit })).toMatchObject({ userId: firstUser, credentialVersion: 8 });
    expect(await sessions.countDocuments({ browserContextHash })).toBe(1);
    expect((await storedUser(firstUser)).sessionPublicationCounter).toBe(1);
  } finally {
    releaseOld.release();
    await Promise.allSettled([held]);
  }
});

it("puede publicar si la fila previa se elimina durante la transacción y bloquea un cierre obsoleto", async () => {
  const userId = await makeUser();
  const browserContextHash = context();
  const old = await publish(userId, browserContextHash);
  const ready = barrier();
  const resume = barrier();
  beforeReplace = async key => {
    if (key !== browserContextHash) return;
    ready.release();
    await resume.ready;
  };
  const held = publish(userId, browserContextHash);
  try {
    await ready.ready;
    expect(await service.revoke({ browserContextHash, publicId: old.publicId, userId })).toBe(true);
    resume.release();
    const latest = await held;
    expect(await service.revoke({ browserContextHash, publicId: old.publicId, userId })).toBe(false);
    expect(await service.validate({ browserContextHash, ...latest })).toMatchObject({ userId });
  } finally {
    resume.release();
    await Promise.allSettled([held]);
  }
});

it("reintenta la colisión del índice de contexto con el mismo ID y revierte el incremento fallido", async () => {
  const userId = await makeUser();
  const browserContextHash = context();
  const candidates: string[] = [];
  beforeReplace = async (_key, publicId) => {
    candidates.push(publicId);
    if (candidates.length === 1) throw new mongoose.mongo.MongoServerError({ message: "duplicate", code: 11000, keyPattern: { browserContextHash: 1 } });
  };
  const latest = await publish(userId, browserContextHash);
  expect(candidates).toEqual([latest.publicId, latest.publicId]);
  expect((await storedUser(userId)).sessionPublicationCounter).toBe(1);
  expect(await service.validate({ browserContextHash, ...latest })).toMatchObject({ userId });
});

it("rechaza una colisión real de publicId sin regenerar la credencial ni confirmar el contador", async () => {
  const userId = await makeUser();
  const existingContext = context();
  await publish(userId, existingContext);
  const targetContext = context();
  const candidates: string[] = [];
  beforeReplace = async (key, publicId) => {
    if (key !== targetContext) return;
    candidates.push(publicId);
    if (candidates.length === 1) {
      await sessions.updateOne({ browserContextHash: existingContext }, { $set: { publicId } }, { writeConcern });
    }
  };
  await expect(publish(userId, targetContext)).rejects.toMatchObject({ code: "SESSION_PUBLICATION_CONFLICT" });
  // Updating the unique key after the first snapshot can cause a transient conflict before MongoDB reports E11000.
  expect(new Set(candidates).size).toBe(1);
  expect(await sessions.findOne({ browserContextHash: existingContext })).toMatchObject({ publicId: candidates[0] });
  expect(await sessions.exists({ browserContextHash: targetContext })).toBeNull();
  expect((await storedUser(userId)).sessionPublicationCounter).toBe(1);
});

it("aborta ante fallo de almacenamiento sin reemplazar la sesión ni incrementar el contador", async () => {
  const userId = await makeUser();
  const browserContextHash = context();
  const old = await publish(userId, browserContextHash);
  const sensitiveDetail = "detalle interno del fallo";
  beforeReplace = async () => { throw new Error(sensitiveDetail); };
  await expect(publish(userId, browserContextHash)).rejects.toMatchObject({
    code: "SESSION_STORAGE_UNAVAILABLE", message: expect.not.stringContaining(sensitiveDetail),
  });
  expect((await storedUser(userId)).sessionPublicationCounter).toBe(1);
  expect(await service.validate({ browserContextHash, ...old })).toMatchObject({ userId });
  vi.spyOn(sessions, "findOne").mockImplementationOnce(() => { throw new Error(sensitiveDetail); });
  await expect(service.validate({ browserContextHash, ...old })).rejects.toMatchObject({
    code: "SESSION_STORAGE_UNAVAILABLE", message: expect.not.stringContaining(sensitiveDetail),
  });
});

it("no entrega credenciales cuando se pierde la confirmación de commit", async () => {
  const userId = await makeUser();
  const browserContextHash = context();
  const startSession = client.startSession.bind(client);
  vi.spyOn(client, "startSession").mockImplementationOnce(options => {
    const session = startSession(options);
    const commit = session.commitTransaction.bind(session);
    vi.spyOn(session, "commitTransaction").mockImplementationOnce(async () => {
      await commit();
      const lost = new mongoose.mongo.MongoServerError({ message: "commit ambiguo", code: 50 });
      lost.addErrorLabel("UnknownTransactionCommitResult");
      throw lost;
    });
    return session;
  });
  await expect(publish(userId, browserContextHash)).rejects.toMatchObject({ code: "SESSION_PUBLICATION_UNCERTAIN" });
  expect(await sessions.countDocuments({ browserContextHash })).toBe(1);
  expect((await storedUser(userId)).sessionPublicationCounter).toBe(1);
});
