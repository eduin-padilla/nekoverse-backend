import { Schema, model, type InferSchemaType } from "mongoose";

export const PUBLIC_SESSION_ID_BYTES = 16;
export const SESSION_SECRET_BYTES = 32;
export const BROWSER_CONTEXT_HASH_BYTES = 32;
export const SESSION_DURATION_MS = 7 * 24 * 60 * 60 * 1_000;

export function isCanonicalBase64Url(value: unknown, bytes: number): value is string {
  return typeof value === "string" && value.length === Math.ceil(bytes * 4 / 3) &&
    /^[A-Za-z0-9_-]+$/.test(value) && Buffer.from(value, "base64url").toString("base64url") === value;
}

const sessionSchema = new Schema({
  browserContextHash: {
    type: String, required: true,
    validate: (value: string) => isCanonicalBase64Url(value, BROWSER_CONTEXT_HASH_BYTES),
  },
  publicId: {
    type: String, required: true,
    validate: (value: string) => isCanonicalBase64Url(value, PUBLIC_SESSION_ID_BYTES),
  },
  secretHash: {
    type: Buffer, required: true, select: false,
    validate: (value: Buffer) => Buffer.isBuffer(value) && value.length === SESSION_SECRET_BYTES,
  },
  userId: { type: Schema.Types.ObjectId, required: true, ref: "User" },
  credentialVersion: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  createdAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
}, { strict: "throw", versionKey: false });

sessionSchema.index({ browserContextHash: 1 }, { unique: true });
sessionSchema.index({ publicId: 1 }, { unique: true });
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type Session = InferSchemaType<typeof sessionSchema>;
export const SessionModel = model("Session", sessionSchema);
