const abuseErrors = {
  AUTH_RATE_LIMITED: { statusCode: 429, message: "Demasiados intentos. Inténtalo más tarde." },
  AUTH_BUSY: { statusCode: 503, message: "El servicio de autenticación está ocupado. Inténtalo más tarde." },
} as const;

export class AuthAbuseError extends Error {
  readonly statusCode: 429 | 503;

  constructor(readonly code: keyof typeof abuseErrors, readonly retryAfterSeconds: number) {
    super(abuseErrors[code].message);
    this.statusCode = abuseErrors[code].statusCode;
  }
}
