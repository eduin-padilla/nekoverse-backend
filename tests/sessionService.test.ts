import { describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { SessionModel } from "../src/modules/auth/models/sessionModel.js";
import { SessionService } from "../src/modules/auth/services/sessionService.js";

const browserContextHash = Buffer.alloc(32, 1).toString("base64url");
const publicId = Buffer.alloc(16).toString("base64url");
const secret = Buffer.alloc(32).toString("base64url");
const userId = new Types.ObjectId();

describe("Contratos de sesiones opacas sin conexión", () => {
  it.each(["", "x".repeat(43), `${secret}=`, `${secret.slice(0, -1)}B`])(
    "rechaza secretos con formato o codificación no canónica (%s)", async invalidSecret => {
      const service = new SessionService();
      await expect(service.validate({ browserContextHash, publicId, secret: invalidSecret })).resolves.toBeNull();
    },
  );

  it("rechaza claves, versiones e identificadores inválidos antes de usar MongoDB", async () => {
    const service = new SessionService();
    const input = { browserContextHash, userId: userId.toHexString(), credentialVersion: 1 };
    await expect(service.publish({ ...input, browserContextHash: "invalid" })).rejects.toMatchObject({ code: "INVALID_SESSION_INPUT" });
    await expect(service.publish({ ...input, userId: "invalid" })).rejects.toMatchObject({ code: "INVALID_SESSION_INPUT" });
    await expect(service.publish({ ...input, credentialVersion: -1 })).rejects.toMatchObject({ code: "INVALID_SESSION_INPUT" });
    await expect(service.publish({ ...input, credentialVersion: 1.5 })).rejects.toMatchObject({ code: "INVALID_SESSION_INPUT" });
    await expect(service.validate({ browserContextHash, publicId: `${publicId}=`, secret })).resolves.toBeNull();
    await expect(service.revoke({ browserContextHash, publicId, userId: "invalid" })).resolves.toBe(false);
  });

  it("el modelo rechaza campos desconocidos e identifica valores inválidos", async () => {
    const payload = {
      browserContextHash, publicId, secretHash: Buffer.alloc(32), userId,
      credentialVersion: 1, createdAt: new Date(), expiresAt: new Date(),
    };
    expect(() => new SessionModel({ ...payload, secret })).toThrow(/strict mode/);
    const malformed = new SessionModel({ ...payload, browserContextHash: "invalid", publicId: "invalid",
      secretHash: Buffer.alloc(1), credentialVersion: 1.5 });
    await expect(malformed.validate()).rejects.toMatchObject({ errors: {
      browserContextHash: expect.any(Error), publicId: expect.any(Error), secretHash: expect.any(Error), credentialVersion: expect.any(Error),
    } });
  });
});
