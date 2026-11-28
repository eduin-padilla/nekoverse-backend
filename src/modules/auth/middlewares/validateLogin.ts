import type { Request, Response, NextFunction } from "express";
import { loginSchema, type LoginInput } from "../schemas/authSchema.js";

export type LoginLocals = { loginInput: LoginInput };

export function validateLogin(req: Request, res: Response<unknown, LoginLocals>, next: NextFunction) {
  const validation = loginSchema.safeParse(req.body);
  if (!validation.success) {
    return res.status(400).json({ success: false, errors: validation.error.flatten() });
  }
  res.locals.loginInput = validation.data;
  next();
}
