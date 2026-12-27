import { randomBytes, randomInt, randomUUID } from "node:crypto";
import {
  DEVICE_AUTH_CONSTANTS,
  type PairingRequestHint,
  type PairingState,
  type PendingPairingDto,
  transitionPairingState,
} from "@tesroid/shared";

interface PairingEntry {
  state: PairingState;
  claimed: boolean;
}

function generatePairingCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-24)
export class DevicePairingTracker {
  private readonly pairings = new Map<string, PairingEntry>();

  start(
    hint: PairingRequestHint,
    nowMs: number,
  ): {
    readonly id: string;
    readonly code: string;
    readonly expiresAtMs: number;
  } {
    this.prune(nowMs);
    while (this.pendingCount() >= DEVICE_AUTH_CONSTANTS.maxPendingPairings) {
      const oldestPendingKey = this.findOldestPendingKey();
      if (oldestPendingKey === undefined) break;
      this.pairings.delete(oldestPendingKey);
    }
    const id = randomBytes(16).toString("hex");
    const code = generatePairingCode();
    const expiresAtMs = nowMs + DEVICE_AUTH_CONSTANTS.pairingCodeTtlMs;
    this.pairings.set(id, {
      state: { kind: "PENDING", id, code, hint, createdAtMs: nowMs, expiresAtMs },
      claimed: false,
    });
    return { id, code, expiresAtMs };
  }

  checkStatus(
    id: string,
    nowMs: number,
    hasDevice: (deviceId: string) => boolean,
    alreadyHoldsDeviceId?: string | null,
  ): {
    readonly state: "pending" | "approved" | "rejected" | "expired" | "unknown";
    readonly approvedDeviceId?: string;
  } {
    const entry = this.pairings.get(id);
    if (entry === undefined) {
      return { state: "unknown" };
    }
    const { nextState } = transitionPairingState(entry.state, { type: "CHECK_EXPIRY", nowMs });
    entry.state = nextState;

    if (nextState.kind === "PENDING") return { state: "pending" };
    if (nextState.kind === "EXPIRED") return { state: "expired" };
    if (nextState.kind === "REJECTED") return { state: "rejected" };
    if (
      !hasDevice(nextState.deviceId) ||
      (!entry.claimed && nowMs - nextState.approvedAtMs >= DEVICE_AUTH_CONSTANTS.pairingCodeTtlMs)
    ) {
      return { state: "expired" };
    }
    entry.claimed = true;
    if (alreadyHoldsDeviceId === nextState.deviceId) {
      return { state: "approved" };
    }
    return { state: "approved", approvedDeviceId: nextState.deviceId };
  }

  approve(id: string, nowMs: number): string | null {
    const entry = this.pairings.get(id);
    if (entry === undefined) {
      return null;
    }
    const deviceId = randomUUID();
    const { nextState, changed } = transitionPairingState(entry.state, {
      type: "APPROVE",
      deviceId,
      nowMs,
    });
    entry.state = nextState;
    if (!changed || nextState.kind !== "APPROVED") {
      return null;
    }
    return deviceId;
  }

  reject(id: string, nowMs: number): boolean {
    const entry = this.pairings.get(id);
    if (entry === undefined) {
      return false;
    }
    const { nextState, changed } = transitionPairingState(entry.state, {
      type: "REJECT",
      nowMs,
    });
    entry.state = nextState;
    return changed && nextState.kind === "REJECTED";
  }

  listPending(nowMs: number): PendingPairingDto[] {
    this.prune(nowMs);
    const pending: PendingPairingDto[] = [];
    for (const entry of this.pairings.values()) {
      if (entry.state.kind === "PENDING") {
        pending.push({
          id: entry.state.id,
          code: entry.state.code,
          deviceLabel: entry.state.hint.deviceLabel,
          browserSummary: entry.state.hint.browserSummary,
          networkHint: entry.state.hint.networkHint,
          createdAtMs: entry.state.createdAtMs,
          expiresAtMs: entry.state.expiresAtMs,
        });
      }
    }
    return pending;
  }

  clear(): void {
    this.pairings.clear();
  }

  private pendingCount(): number {
    let count = 0;
    for (const entry of this.pairings.values()) {
      if (entry.state.kind === "PENDING") count += 1;
    }
    return count;
  }

  private findOldestPendingKey(): string | undefined {
    for (const [id, entry] of this.pairings) {
      if (entry.state.kind === "PENDING") return id;
    }
    return undefined;
  }

  private prune(nowMs: number): void {
    const terminalRetentionMs = 60_000;
    for (const [id, entry] of this.pairings) {
      const { nextState } = transitionPairingState(entry.state, { type: "CHECK_EXPIRY", nowMs });
      entry.state = nextState;
      if (nextState.kind === "EXPIRED" && nowMs - nextState.expiredAtMs > terminalRetentionMs) {
        this.pairings.delete(id);
      } else if (
        nextState.kind === "REJECTED" &&
        nowMs - nextState.rejectedAtMs > terminalRetentionMs
      ) {
        this.pairings.delete(id);
      } else if (
        nextState.kind === "APPROVED" &&
        ((entry.claimed && nowMs - nextState.approvedAtMs > terminalRetentionMs) ||
          (!entry.claimed &&
            nowMs - nextState.approvedAtMs >= DEVICE_AUTH_CONSTANTS.pairingCodeTtlMs))
      ) {
        this.pairings.delete(id);
      }
    }
  }
}
