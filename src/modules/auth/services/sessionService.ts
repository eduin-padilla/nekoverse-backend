import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mongo, Types } from "mongoose";
import {
  BROWSER_CONTEXT_HASH_BYTES, PUBLIC_SESSION_ID_BYTES, SESSION_DURATION_MS, SESSION_SECRET_BYTES,
  isCanonicalBase64Url, SessionModel, type Session,
} from "../models/sessionModel.js";
import { UserModel } from "../models/userModel.js";

const READ_TIMEOUT_MS = 1_000;
const TRANSACTION_TIMEOUT_MS = 5_000;
const MAX_CONTEXT_COLLISION_ATTEMPTS = 3;
const WRITE_CONCERN = { w: "majority", journal: true } as const;
const TRANSACTION_OPTIONS = {
  readPreference: "primary", readConcern: { level: "snapshot" }, writeConcern: WRITE_CONCERN,
} as const;

const serviceErrors = {
  INVALID_SESSION_INPUT: "Los datos de sesión no son válidos.",
  STALE_CREDENTIALS: "Las credenciales verificadas ya no están vigentes.",
  SESSION_PUBLICATION_CONFLICT: "No se pudo publicar la sesión por un conflicto.",
  SESSION_PUBLICATION_UNCERTAIN: "No se pudo confirmar el resultado de la publicación.",
  SESSION_STORAGE_UNAVAILABLE: "El almacenamiento de sesiones no está disponible.",
} as const;

export class SessionServiceError extends Error {
  constructor(readonly code: keyof typeof serviceErrors) {
    super(serviceErrors[code]);
    this.name = "SessionServiceError";
  }
}

type PublishInput = { browserContextHash: string; userId: string; credentialVersion: number };
type SessionKey = { browserContextHash: string; publicId: string };
type PublishedSession = { publicId: string; secret: string; expiresAt: Date };

function hashSecret(secret: string) {
  return createHash("sha256").update(Buffer.from(secret, "base64url")).digest();
}

function validContext(value: unknown) {
  return isCanonicalBase64Url(value, BROWSER_CONTEXT_HASH_BYTES);
}

function validKey(key: SessionKey) {
  return validContext(key.browserContextHash) && isCanonicalBase64Url(key.publicId, PUBLIC_SESSION_ID_BYTES);
}

function validUserId(userId: string) {
  return typeof userId === "string" && /^[0-9a-f]{24}$/.test(userId);
}

export class SessionService {
  private indexesReady?: Promise<void>;

  constructor(private readonly sessions = SessionModel, private readonly users = UserModel) {
    if (sessions.db !== users.db) throw new SessionServiceError("INVALID_SESSION_INPUT");
  }

  private prepareIndexes() {
    this.indexesReady ??= this.sessions.createIndexes().then(() => {}, () => {
      this.indexesReady = undefined;
      throw new SessionServiceError("SESSION_STORAGE_UNAVAILABLE");
    });
    return this.indexesReady;
  }

  async publish(input: PublishInput): Promise<PublishedSession> {
    const { browserContextHash, userId, credentialVersion } = input;
    if (!validContext(browserContextHash) || !validUserId(userId) ||
        !Number.isSafeInteger(credentialVersion) || credentialVersion < 0) {
      throw new SessionServiceError("INVALID_SESSION_INPUT");
    }
    await this.prepareIndexes();

    const publicId = randomBytes(PUBLIC_SESSION_ID_BYTES).toString("base64url");
    const secret = randomBytes(SESSION_SECRET_BYTES).toString("base64url");
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + SESSION_DURATION_MS);
    const candidate: Session = {
      browserContextHash, publicId, secretHash: hashSecret(secret), userId: new Types.ObjectId(userId),
      credentialVersion, createdAt, expiresAt,
    };
    await this.publishTransaction(candidate);
    return { publicId, secret, expiresAt };
  }

  private async publishTransaction(candidate: Session) {
    const deadline = performance.now() + TRANSACTION_TIMEOUT_MS;
    for (let attempt = 1; attempt <= MAX_CONTEXT_COLLISION_ATTEMPTS; attempt++) {
      let callbackCompleted = false;
      try {
        await this.sessions.db.getClient().withSession(session => session.withTransaction(async () => {
          callbackCompleted = false;
          const user = await this.users.updateOne(
            { _id: candidate.userId, isActive: true, tokenVersion: candidate.credentialVersion },
            { $inc: { sessionPublicationCounter: 1 } },
            { session, timestamps: false },
          ).exec();
          if (user.matchedCount !== 1) throw new SessionServiceError("STALE_CREDENTIALS");

          await this.sessions.replaceOne({ browserContextHash: candidate.browserContextHash }, candidate,
            { session, upsert: true, runValidators: true }).exec();
          callbackCompleted = true;
        }, { ...TRANSACTION_OPTIONS, timeoutMS: Math.max(1, Math.ceil(deadline - performance.now())) }));
        return;
      } catch (error) {
        if (error instanceof SessionServiceError) throw error;
        if (error instanceof mongo.MongoError && error.hasErrorLabel("UnknownTransactionCommitResult")) {
          throw new SessionServiceError("SESSION_PUBLICATION_UNCERTAIN");
        }
        if (callbackCompleted && !(error instanceof mongo.MongoError && error.hasErrorLabel("TransientTransactionError"))) {
          throw new SessionServiceError("SESSION_PUBLICATION_UNCERTAIN");
        }
        if (error instanceof mongo.MongoServerError && error.code === 11000) {
          // A concurrent first upsert can lose the unique index race after its transaction aborts.
          if (!callbackCompleted && error.keyPattern?.browserContextHash === 1 &&
              attempt < MAX_CONTEXT_COLLISION_ATTEMPTS && performance.now() < deadline) continue;
          throw new SessionServiceError("SESSION_PUBLICATION_CONFLICT");
        }
        throw new SessionServiceError("SESSION_STORAGE_UNAVAILABLE");
      }
    }
  }

  async validate(input: SessionKey & { secret: string }) {
    const { browserContextHash, publicId, secret } = input;
    if (!validKey(input) || !isCanonicalBase64Url(secret, SESSION_SECRET_BYTES)) return null;
    await this.prepareIndexes();
    try {
      const session = await this.sessions.findOne({ browserContextHash }).select("+secretHash")
        .read("primary").readConcern("linearizable").maxTimeMS(READ_TIMEOUT_MS).exec();
      if (!session || session.publicId !== publicId || session.expiresAt.getTime() <= Date.now() ||
          !Buffer.isBuffer(session.secretHash) || session.secretHash.length !== SESSION_SECRET_BYTES ||
          !timingSafeEqual(session.secretHash, hashSecret(secret))) return null;

      const user = await this.users.findById(session.userId).select("_id role isActive tokenVersion")
        .read("primary").readConcern("linearizable").maxTimeMS(READ_TIMEOUT_MS).exec();
      if (!user?.isActive || user.tokenVersion !== session.credentialVersion || session.expiresAt.getTime() <= Date.now()) return null;
      return { publicId, userId: user._id.toHexString(), role: user.role,
        credentialVersion: session.credentialVersion, expiresAt: session.expiresAt };
    } catch {
      throw new SessionServiceError("SESSION_STORAGE_UNAVAILABLE");
    }
  }

  // The caller must authenticate the target before requesting revocation.
  async revoke(input: SessionKey & { userId: string }): Promise<boolean> {
    if (!validKey(input) || !validUserId(input.userId)) return false;
    const { browserContextHash, publicId, userId } = input;
    await this.prepareIndexes();
    try {
      const result = await this.sessions.deleteOne({ browserContextHash, publicId, userId },
        { writeConcern: WRITE_CONCERN, maxTimeMS: READ_TIMEOUT_MS }).exec();
      return result.deletedCount === 1;
    } catch {
      throw new SessionServiceError("SESSION_STORAGE_UNAVAILABLE");
    }
  }
}
