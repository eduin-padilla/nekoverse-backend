import type { Request, Response, NextFunction } from "express";
import { readSessionCookie, SESSION_HEADER, sessionChanged, verifySessionToken } from "../modules/auth/sessionCookie.js";
import { UserModel } from "../modules/auth/models/userModel.js";
import { isSafeMethod } from "./csrfMiddleware.js";

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    role: "user" | "admin";
    tokenVersion: number;
    credentialId?: string;
  };
}

export async function authMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const cookie = readSessionCookie(req);
  const authorization = req.headers.authorization;
  const token = cookie ?? (authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined);
  if (!token) {
    return res.status(401).json({ success: false, message: "No estás autenticado" });
  }

  const claims = verifySessionToken(token);
  if (!claims || (cookie && !claims.jti)) {
    return res.status(401).json({ success: false, message: "Token inválido o expirado" });
  }
  if (cookie && !isSafeMethod(req.method) && req.get(SESSION_HEADER) !== claims.jti) {
    return sessionChanged(res);
  }

  let user;
  try {
    user = await UserModel.findById(claims.sub).select("_id role isActive tokenVersion");
  } catch (error) {
    return next(error);
  }

  if (!user || !user.isActive) {
    return res.status(401).json({ success: false, message: "Usuario inexistente o inactivo" });
  }

  if (user.tokenVersion !== claims.tokenVersion) {
    return res.status(401).json({ success: false, message: "La sesión ha expirado. Inicia sesión nuevamente" });
  }

  req.user = { id: user._id.toString(), role: user.role as "user" | "admin", tokenVersion: claims.tokenVersion,
    ...(cookie ? { credentialId: claims.jti } : {}),
  };
  next();
}
