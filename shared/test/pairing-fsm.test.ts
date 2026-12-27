import { describe, expect, it } from "vitest";
import {
  DEVICE_AUTH_CONSTANTS,
  normalizeDeviceName,
  type PairingState,
  transitionPairingState,
} from "../src/auth/pairing-fsm.js";

const SAMPLE_HINT = {
  deviceLabel: "Tesla",
  browserSummary: "Chromium",
  networkHint: "direct",
} as const;

function makePending(nowMs = 1_000): PairingState {
  return {
    kind: "PENDING",
    id: "pair-1",
    code: "123456",
    hint: SAMPLE_HINT,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + DEVICE_AUTH_CONSTANTS.pairingCodeTtlMs,
  };
}

describe("仕様 01 AC-24 ペアリング状態機械と端末名検証", () => {
  it("transitions PENDING through APPROVE, REJECT, CHECK_EXPIRY, and rejects expired approval", () => {
    const pending = makePending(1_000);

    expect(transitionPairingState(pending, { type: "CHECK_EXPIRY", nowMs: 2_000 })).toEqual({
      nextState: pending,
      changed: false,
    });

    const approved = transitionPairingState(pending, {
      type: "APPROVE",
      deviceId: "dev-1",
      nowMs: 2_000,
    });
    expect(approved).toEqual({
      nextState: { kind: "APPROVED", id: "pair-1", deviceId: "dev-1", approvedAtMs: 2_000 },
      changed: true,
    });

    // Terminal states ignore subsequent transitions.
    expect(transitionPairingState(approved.nextState, { type: "REJECT", nowMs: 3_000 })).toEqual({
      nextState: approved.nextState,
      changed: false,
    });

    const rejected = transitionPairingState(pending, { type: "REJECT", nowMs: 2_000 });
    expect(rejected).toEqual({
      nextState: { kind: "REJECTED", id: "pair-1", rejectedAtMs: 2_000 },
      changed: true,
    });
    expect(
      transitionPairingState(rejected.nextState, {
        type: "APPROVE",
        deviceId: "dev-2",
        nowMs: 3_000,
      }),
    ).toEqual({
      nextState: rejected.nextState,
      changed: false,
    });

    const expiredAt = 1_000 + DEVICE_AUTH_CONSTANTS.pairingCodeTtlMs;
    const expired = transitionPairingState(pending, {
      type: "APPROVE",
      deviceId: "dev-3",
      nowMs: expiredAt,
    });
    expect(expired).toEqual({
      nextState: { kind: "EXPIRED", id: "pair-1", expiredAtMs: expiredAt },
      changed: true,
    });
    expect(
      transitionPairingState(expired.nextState, {
        type: "APPROVE",
        deviceId: "dev-4",
        nowMs: expiredAt + 1,
      }),
    ).toEqual({
      nextState: expired.nextState,
      changed: false,
    });
  });

  it("validates and trims device names cleanly", () => {
    expect(normalizeDeviceName("  Model Y Front  ")).toBe("Model Y Front");
    expect(normalizeDeviceName("")).toBe("");
    expect(normalizeDeviceName("a".repeat(DEVICE_AUTH_CONSTANTS.deviceNameMaxLength))).toHaveLength(
      DEVICE_AUTH_CONSTANTS.deviceNameMaxLength,
    );
    expect(
      normalizeDeviceName("a".repeat(DEVICE_AUTH_CONSTANTS.deviceNameMaxLength + 1)),
    ).toBeNull();
    expect(normalizeDeviceName("bad\nname")).toBeNull();
    expect(normalizeDeviceName(123)).toBeNull();
  });
});
