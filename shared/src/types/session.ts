import type { TransportMode } from "../transport/webrtc-signaling-limits.js";
import type { PowerState } from "./power.js";

export const SESSION_ROLES = [
  "PRIMARY",
  "ACTING_PRIMARY",
  "SECONDARY_STREAMING",
  "SECONDARY_STANDBY",
] as const;

export type SessionRole = (typeof SESSION_ROLES)[number];

export type PrimaryPlaybackMode = "INTERACTIVE" | "LIVE" | "CATCHUP" | "BUFFER_HOLD";

export interface PrimarySyncMetadata {
  readonly primaryRenderedPts: number | null;
  readonly primaryFeedbackAgeMs: number | null;
  readonly primaryTargetBufferMs: number;
  readonly primaryMode: PrimaryPlaybackMode | null;
}

export interface AuthLockoutStatus {
  readonly consecutiveFailures: number;
  readonly isLocked: boolean;
  readonly remainingAttempts: number;
  readonly lastFailureAt: string | null;
}

export const AUTH_SECURITY_CONSTANTS = {
  maxConsecutiveFailures: 10,
  warningRemainingThreshold: 5,
  tokenBytes: 32,
  tokenHexLength: 64,
  tokenTtlMs: 86_400_000,
  tokenSweepIntervalMs: 600_000,
  lockoutShutdownDelayMs: 200,
  bcryptCost: 10,
} as const;

export const FACTORY_RESET_DATA_ENTRIES = [
  "config.json",
  "browser-profile",
  "settings.json",
  "chrome-profile",
  "lockout.json",
  "device-auth.json",
  "telemetry",
  "telemetry-reporting.json",
  "telemetry-identity.json",
] as const;

export interface SystemStatusResponse {
  readonly isSetupCompleted: boolean;
  readonly hasActiveSession: boolean;
  readonly powerState: PowerState;
  readonly consecutiveFailures: number;
  readonly isLocked: boolean;
  readonly remainingAttempts: number;
  readonly locale: string;
  readonly allowFileUrl?: boolean;
  readonly legacyDataDetected?: boolean;
  readonly legacyPinRequired?: boolean;
  readonly devicePinlessEligible?: boolean;
  readonly transportMode?: TransportMode;
  readonly requestViaRelay?: boolean;
  readonly webrtcTurnConfigured?: boolean;
  readonly appVersion?: string;
}

export interface SystemResetResponse {
  readonly ok: boolean;
  readonly restarting: boolean;
}

export type DeviceKind = "car" | "admin";

export interface PublicDeviceRecord {
  readonly id: string;
  readonly kind: DeviceKind;
  readonly name: string;
  readonly pinless: boolean;
  readonly createdAtMs: number;
  readonly lastSeenMs: number;
}

export interface DeviceGateStatusResponse {
  readonly enabled: boolean;
  readonly adminCount: number;
  readonly carCount: number;
}

export interface AdminInviteResponse {
  readonly inviteId: string;
  readonly invitePath: string;
  readonly inviteUrl: string;
  readonly qrSvg: string;
  readonly expiresAtMs: number;
}

export interface AdminInviteStatusResponse {
  readonly state: "pending" | "consumed" | "expired" | "unknown";
}

export interface DeviceOnboardingCompleteRequest {
  readonly deviceName?: string;
  readonly pinless?: boolean;
}

export interface DeviceOnboardingCompleteResponse {
  readonly ok: true;
  readonly gate: DeviceGateStatusResponse;
  readonly device: PublicDeviceRecord;
}

export interface PendingPairingDto {
  readonly id: string;
  readonly code: string;
  readonly deviceLabel: string;
  readonly browserSummary: string;
  readonly networkHint: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface AdminPairStateResponse {
  readonly enabled: boolean;
  readonly pending: readonly PendingPairingDto[];
  readonly devices: readonly PublicDeviceRecord[];
}

export interface PairingStatusResponse {
  readonly state: "pending" | "approved" | "rejected" | "expired" | "unknown";
}
