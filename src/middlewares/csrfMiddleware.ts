import type { RequestHandler } from "express";
import { env } from "../config/env.js";
import { readSessionCookie } from "../modules/auth/sessionCookie.js";

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);
const browserEntryPoints = new Set(["/auth/login", "/auth/register", "/auth/logout/local"]);

export function isSafeMethod(method: string) {
  return safeMethods.has(method);
}

export const csrfMiddleware: RequestHandler = (req, res, next) => {
  if (isSafeMethod(req.method)) return next();

  const origin = req.get("Origin");
  const path = req.path.toLowerCase().replace(/\/+$/, "");
  // Existing non-browser Bearer clients can keep using protected endpoints.
  if (!origin && !browserEntryPoints.has(path) && !readSessionCookie(req) && req.get("Authorization")?.startsWith("Bearer ")) return next();

  if (origin !== new URL(env.CLIENT_URL).origin || req.get("X-Neko-CSRF") !== "1") {
    return res.status(403).json({ success: false, code: "CSRF_REJECTED", message: "Solicitud de origen no autorizado" });
  }

  next();
};
