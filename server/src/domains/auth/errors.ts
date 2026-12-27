export type AuthErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "LOCKED_OUT"
  | "INVALID_PIN"
  | "SETUP_REQUIRED"
  | "ADMIN_DEVICE_REQUIRED"
  | "CAR_DEVICE_REQUIRED"
  | "INVALID_DEVICE_NAME"
  | "LAST_ADMIN_PROTECTED";

export class AuthDomainError extends Error {
  readonly code: AuthErrorCode;
  readonly statusCode: 400 | 401 | 403;

  constructor(code: AuthErrorCode, message: string, statusCode: 400 | 401 | 403) {
    super(message);
    this.name = "AuthDomainError";
    this.code = code;
    this.statusCode = statusCode;
  }
}
