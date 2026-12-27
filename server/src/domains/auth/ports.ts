import type {
  AdminPairStateResponse,
  AuthLockoutStatus,
  DeviceGateStatusResponse,
  DeviceKind,
  PairingRequestHint,
  PublicDeviceRecord,
  SessionRole,
} from "@tesroid/shared";

export type { AuthRateLimitDecision, AuthRateLimiterPort } from "./rate-limiter.js";

export interface PasswordHasher {
  hash(pin: string, cost: number): Promise<string>;
  verify(pin: string, hash: string): Promise<boolean>;
}

export interface TokenGenerator {
  generateHexToken(byteLength: number): string;
}

export interface LockoutShutdownHandler {
  onLockoutTriggered(): Promise<void>;
}

export interface LockoutRecord {
  readonly consecutiveFailures: number;
  readonly isLocked: boolean;
  readonly lastFailureAt: string | null;
}

export interface TokenRecord {
  readonly token: string;
  readonly role: SessionRole;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly deviceId?: string | null;
}

export type PinCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "NOT_SETUP" | "EMPTY_PIN" | "INVALID_PIN" | "LOCKED";
      readonly statusCode: 400 | 401 | 403;
      readonly remainingAttempts: number;
    };

export type PinVerifyResult =
  | { readonly ok: true; readonly token: string; readonly role: SessionRole }
  | {
      readonly ok: false;
      readonly reason: "NOT_SETUP" | "EMPTY_PIN" | "INVALID_PIN" | "LOCKED";
      readonly statusCode: 400 | 401 | 403;
      readonly remainingAttempts: number;
    };

export interface AuthServicePort {
  assertNotLockedAtStartup(): Promise<void>;
  getLockoutStatus(): AuthLockoutStatus;
  hashPin(pin: string): Promise<string>;
  verifyPin(
    pin: string,
    role?: Extract<SessionRole, "PRIMARY" | "SECONDARY_STREAMING">,
    deviceId?: string | null,
  ): Promise<PinVerifyResult>;
  verifyPinAgainstHash(pin: string, expectedHash: string | null): Promise<PinCheckResult>;
  verifyToken(token: string): TokenRecord | null;
  issueToken(role: SessionRole, deviceId?: string | null): TokenRecord;
  revokeToken(token: string): void;
  revokeTokensByDeviceId?(deviceId: string): readonly string[];
  bindTokenToDevice?(token: string, deviceId: string): void;
  revokeAllTokens(): void;
  resetLockout(): Promise<void>;
  startTokenSweep(): void;
  stopTokenSweep(): void;
}

export interface DeviceAuthPort {
  load(): Promise<void>;
  isGateEnabled(): boolean;
  getGateStatus(): DeviceGateStatusResponse;
  setGateEnabled(enabled: boolean): Promise<DeviceGateStatusResponse>;
  createAdminInvite(): {
    readonly id: string;
    readonly token: string;
    readonly expiresAtMs: number;
  };
  checkAdminInviteStatus(inviteId: string): "pending" | "consumed" | "expired" | "unknown";
  completeOnboarding(options: {
    readonly existingCarDeviceId?: string | null;
    readonly name?: string;
    readonly pinless?: boolean;
  }): Promise<{
    readonly gate: DeviceGateStatusResponse;
    readonly device: PublicDeviceRecord;
    readonly deviceCookieValue: string;
    readonly trustToken: string | null;
  }>;
  redeemAdminInvite(
    token: string,
    rawName?: string,
  ): Promise<{ readonly device: PublicDeviceRecord; readonly cookieValue: string } | null>;
  startPairing(hint: PairingRequestHint): {
    readonly id: string;
    readonly code: string;
    readonly expiresAtMs: number;
  };
  checkPairingStatus(
    id: string,
    currentCarDeviceId?: string | null,
  ): {
    readonly state: "pending" | "approved" | "rejected" | "expired" | "unknown";
    readonly cookieValue?: string;
  };
  hasApprovedCarDevice?(deviceId: string): boolean;
  approvePairing(
    id: string,
    options?: { readonly name?: string; readonly pinless?: boolean },
  ): Promise<PublicDeviceRecord | null>;
  rejectPairing(id: string): boolean;
  getAdminState(): AdminPairStateResponse;
  verifyCarCookie(rawCookieValue: string | null | undefined): {
    readonly device: PublicDeviceRecord;
    readonly refreshedCookieValue: string;
  } | null;
  verifyAdminCookie(rawCookieValue: string | null | undefined): PublicDeviceRecord | null;
  updateDevice(
    deviceId: string,
    patch: { readonly name?: string; readonly pinless?: boolean },
  ): Promise<PublicDeviceRecord | null>;
  revokeDevice(
    deviceId: string,
  ): Promise<{ readonly revoked: boolean; readonly kind?: DeviceKind }>;
  issueDeviceTrust(deviceId: string): Promise<string | null>;
  isDeviceTrustEligible(deviceId: string, rawTrustToken: string | null | undefined): boolean;
  verifyDeviceTrust(deviceId: string, rawTrustToken: string | null | undefined): boolean;
  revokeAllDeviceTrust(): Promise<void>;
}
