import { createHmac, randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { ipKeyGenerator, MemoryStore, rateLimit, type Options, type RateLimitInfo } from "express-rate-limit";
import type { AuthenticatedRequest } from "../../../middlewares/authMiddleware.js";
import { AuthAbuseError } from "../authAbuseErrors.js";
import type { LoginLocals } from "./validateLogin.js";

const MINUTE = 60_000;
const IPV6_SUBNET = 56;
// In-memory counters and their HMAC key share the same process lifetime.
const loginKeySecret = randomBytes(32);

class AuthMemoryStore extends MemoryStore {
  override async increment(key: string) {
    const increment = super.increment(key);
    // In 8.7.1 the increment is synchronous, but the promise exposes a live record.
    // Snapshot before yielding so neither concurrent increments nor rollover can change this receipt.
    const client = this.current.get(key);
    const snapshot = client && { totalHits: client.totalHits, resetTime: new Date(client.resetTime) };
    const result = await increment;
    return snapshot ?? result;
  }

  refundRejectedRequest({ key, resetTime }: RateLimitInfo) {
    const client = this.current.get(key) ?? this.previous.get(key);
    if (client && resetTime && client.resetTime.getTime() === resetTime.getTime() && Date.now() < resetTime.getTime()) {
      client.totalHits--;
    }
  }
}

function authLimiter(limit: number, windowMs: number, options: Partial<Options> = {}) {
  const requestPropertyName = "authRateLimit";
  const store = new AuthMemoryStore();
  return rateLimit({
    limit, windowMs, legacyHeaders: false, standardHeaders: false, passOnStoreError: false,
    ...options,
    requestPropertyName, store,
    handler: (req: Request & { authRateLimit?: RateLimitInfo }, _res, next) => {
      const info = req[requestPropertyName];
      if (info && options.skipSuccessfulRequests) store.refundRejectedRequest(info);
      const resetTime = info?.resetTime?.getTime() ?? Date.now() + windowMs;
      next(new AuthAbuseError("AUTH_RATE_LIMITED", Math.max(1, Math.ceil((resetTime - Date.now()) / 1000))));
    },
  });
}

function createLoginIdentityLimiter() {
  return authLimiter(5, 10 * MINUTE, {
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => (res.statusCode >= 200 && res.statusCode < 300) || res.statusCode >= 500,
    keyGenerator: (req, res: Response<unknown, Partial<LoginLocals>>) => {
      const { loginInput } = res.locals;
      if (!req.ip || !loginInput) throw new Error("Faltan datos para limitar el acceso");
      const network = ipKeyGenerator(req.ip, IPV6_SUBNET);
      return createHmac("sha256", loginKeySecret).update(JSON.stringify([loginInput.email, network])).digest("hex");
    },
  });
}

export const loginIpLimit = authLimiter(30, 10 * MINUTE, { ipv6Subnet: IPV6_SUBNET });
export const loginIdentityLimit = createLoginIdentityLimiter();
export const registerIpLimit = authLimiter(5, 30 * MINUTE, { ipv6Subnet: IPV6_SUBNET });
export const changePasswordIpLimit = authLimiter(20, 15 * MINUTE, { ipv6Subnet: IPV6_SUBNET });
export const changePasswordUserLimit = authLimiter(5, 15 * MINUTE, {
  keyGenerator: (req: AuthenticatedRequest) => {
    if (!req.user) throw new Error("Falta el usuario autenticado");
    return req.user.id;
  },
});
