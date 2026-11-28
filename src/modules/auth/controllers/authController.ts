import type { Request, Response, NextFunction } from "express";
import { registerSchema, loginSchema, updateProfileSchema, changePasswordSchema } from "../schemas/authSchema.js";
import { getUserProfile, loginUser, registerUser, updateUserProfile, changeUserPassword, logoutUser } from "../services/authService.js";
import type { AuthenticatedRequest } from "../../../middlewares/authMiddleware.js";
import { clearSessionCookie, readSessionCookie, SESSION_HEADER, sessionChanged, setSessionCookie, verifySessionToken } from "../sessionCookie.js";


export async function registerController(req: Request, res: Response, next: NextFunction) {
  try {
    const validation = registerSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({ success: false, errors: validation.error.flatten() });
    }

    const user = await registerUser(validation.data);

    return res.status(201).json({ success: true, message: "Usuario registrado correctamente", data: user });
  } catch (error) {
    next(error);
  }
}

export async function loginController(req: Request, res: Response, next: NextFunction) {
  try {
    const validation = loginSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({ success: false, errors: validation.error.flatten() });
    }

    const { token, sessionId, user } = await loginUser(validation.data);
    setSessionCookie(res, token);

    return res.status(200).json({ success: true, message: "Inicio de sesión exitoso", data: { sessionId, user } });
  } catch (error) {
    next(error);
  }
}

export async function getProfileController(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: "No estás autenticado" });
    }

    const user = await getUserProfile(req.user.id);

    if (!user) {
      return res.status(401).json({ success: false, message: "La sesión ya no está activa" });
    }

    return res.status(200).json({ success: true, data: user, sessionId: req.user.credentialId });
  } catch (error) {
    next(error);
  }
}

export async function updateProfileController(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    if (!req.user) return res.status(401).json({ success: false, message: "No estás autenticado" });

    const validation = updateProfileSchema.safeParse(req.body);
    if (!validation.success) return res.status(400).json({ success: false, errors: validation.error.flatten() });

    const user = await updateUserProfile(req.user.id, validation.data);
    return res.status(200).json({ success: true, message: "Perfil actualizado correctamente", data: user });
  } catch (error) {
    next(error);
  }
}

export async function changePasswordController(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    if (!req.user) return res.status(401).json({ success: false, message: "No estás autenticado" });

    const validation = changePasswordSchema.safeParse(req.body);
    if (!validation.success) return res.status(400).json({ success: false, errors: validation.error.flatten() });

    const result = await changeUserPassword(req.user.id, req.user.tokenVersion, validation.data);
    if (req.user.credentialId) clearSessionCookie(res);
    return res.status(200).json({ success: true, message: result.message });
  } catch (error) {
    next(error);
  }
}

export async function logoutController(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    if (!req.user) return res.status(401).json({ success: false, message: "No estás autenticado" });

    const result = await logoutUser(req.user.id, req.user.tokenVersion);
    if (req.user.credentialId) clearSessionCookie(res);
    return res.status(200).json({ success: true, message: result.message });
  } catch (error) {
    next(error);
  }
}

export function logoutLocallyController(req: Request, res: Response) {
  const cookie = readSessionCookie(req);
  if (cookie) {
    // Expiration is ignored only to identify the cookie that the browser asked to remove.
    const claims = verifySessionToken(cookie, true);
    if (!claims?.jti || req.get(SESSION_HEADER) !== claims.jti) return sessionChanged(res);
    clearSessionCookie(res);
  }
  return res.status(204).end();
}
