import type { CookieOptions, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { env } from "../../config/env.js";

export const SESSION_SECONDS = 7 * 24 * 60 * 60;
export const SESSION_HEADER = "X-Neko-Session";
const secure = env.NODE_ENV === "production";
export const sessionCookieName = secure ? "__Host-neko_session" : "neko_session";
const cookieOptions: CookieOptions = { httpOnly: true, secure, sameSite: "lax", path: "/" };

const claimsSchema = z.object({
  sub: z.string().regex(/^[0-9a-f]{24}$/i),
  tokenVersion: z.number().int().nonnegative(),
  jti: z.uuid().optional(),
});

export function readSessionCookie(req: Request): string | undefined {
  const token: unknown = req.cookies?.[sessionCookieName];
  return typeof token === "string" && token ? token : undefined;
}

export function verifySessionToken(token: string, ignoreExpiration = false) {
  try {
    const claims = claimsSchema.safeParse(jwt.verify(token, env.JWT_SECRET, { algorithms: ["HS256"], ignoreExpiration }));
    return claims.success ? claims.data : undefined;
  } catch {
    return undefined;
  }
}

export function setSessionCookie(res: Response, token: string) {
  res.cookie(sessionCookieName, token, { ...cookieOptions, maxAge: SESSION_SECONDS * 1000 });
}

export function clearSessionCookie(res: Response) {
  res.clearCookie(sessionCookieName, cookieOptions);
}

export function sessionChanged(res: Response) {
  return res.status(409).json({ success: false, code: "SESSION_CHANGED", message: "La sesión cambió en el navegador" });
}
