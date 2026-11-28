import type { ErrorRequestHandler, RequestHandler } from "express";
import { TenraiApiError } from "../integrations/tenrai/tenraiClient.js";
import { AuthAbuseError } from "../modules/auth/authAbuseErrors.js";

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({ success: false, message: `Ruta no encontrada: ${req.method} ${req.originalUrl}` });
};

export const errorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent) return next(error);

  if (error instanceof AuthAbuseError) {
    res.set("Retry-After", String(error.retryAfterSeconds));
    res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
    return;
  }

  if (error instanceof TenraiApiError) {
    res.status(error.statusCode).json({ success: false, message: error.message });
    return;
  }

  const statusCode = typeof error.statusCode === "number" ? error.statusCode : 500;

  if (statusCode >= 500) {
    if (/^\/api\/v1\/auth(?:\/|$)/i.test(req.path)) console.error("Error interno en una solicitud de autenticación", { statusCode });
    else console.error(error);
  }

  res.status(statusCode).json({
    success: false,
    message: statusCode >= 500 ? "Error interno del servidor" : error.message
  });
};
