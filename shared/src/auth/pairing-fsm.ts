export const DEVICE_AUTH_CONSTANTS = {
  pairingCodeTtlMs: 300_000,
  adminInviteTtlMs: 600_000,
  maxPendingPairings: 20,
  maxPendingInvites: 5,
  deviceNameMaxLength: 32,
  cookieMaxAgeSec: 34_560_000,
  deviceCookieName: "tesroid_device",
  adminCookieName: "tesroid_admin",
  trustCookieName: "tesroid_trust",
} as const;

export interface PairingRequestHint {
  readonly deviceLabel: string;
  readonly browserSummary: string;
  readonly networkHint: string;
}

export type PairingState =
  | {
      readonly kind: "PENDING";
      readonly id: string;
      readonly code: string;
      readonly hint: PairingRequestHint;
      readonly createdAtMs: number;
      readonly expiresAtMs: number;
    }
  | {
      readonly kind: "APPROVED";
      readonly id: string;
      readonly deviceId: string;
      readonly approvedAtMs: number;
    }
  | {
      readonly kind: "REJECTED";
      readonly id: string;
      readonly rejectedAtMs: number;
    }
  | {
      readonly kind: "EXPIRED";
      readonly id: string;
      readonly expiredAtMs: number;
    };

export type PairingEvent =
  | { readonly type: "APPROVE"; readonly deviceId: string; readonly nowMs: number }
  | { readonly type: "REJECT"; readonly nowMs: number }
  | { readonly type: "CHECK_EXPIRY"; readonly nowMs: number };

export interface PairingTransition {
  readonly nextState: PairingState;
  readonly changed: boolean;
}

function assertNever(value: never): never {
  throw new Error(`Unexpected pairing state/event: ${JSON.stringify(value)}`);
}

// Spec: docs/specs/01-auth-security.md#2.5 / docs/domain/auth-settings.md#4
export function transitionPairingState(
  state: PairingState,
  event: PairingEvent,
): PairingTransition {
  switch (state.kind) {
    case "PENDING": {
      if (event.nowMs >= state.expiresAtMs) {
        return {
          nextState: { kind: "EXPIRED", id: state.id, expiredAtMs: state.expiresAtMs },
          changed: true,
        };
      }
      switch (event.type) {
        case "APPROVE":
          return {
            nextState: {
              kind: "APPROVED",
              id: state.id,
              deviceId: event.deviceId,
              approvedAtMs: event.nowMs,
            },
            changed: true,
          };
        case "REJECT":
          return {
            nextState: { kind: "REJECTED", id: state.id, rejectedAtMs: event.nowMs },
            changed: true,
          };
        case "CHECK_EXPIRY":
          return { nextState: state, changed: false };
        default:
          return assertNever(event);
      }
    }
    case "APPROVED":
    case "REJECTED":
    case "EXPIRED":
      return { nextState: state, changed: false };
    default:
      return assertNever(state);
  }
}

// Spec: docs/specs/01-auth-security.md#2.5
export function normalizeDeviceName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length > DEVICE_AUTH_CONSTANTS.deviceNameMaxLength) {
    return null;
  }
  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      return null;
    }
  }
  return trimmed;
}
