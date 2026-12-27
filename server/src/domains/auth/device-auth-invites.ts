import { randomBytes, timingSafeEqual } from "node:crypto";
import { DEVICE_AUTH_CONSTANTS } from "@tesroid/shared";
import { sha256Hex } from "./device-auth-persistence.js";

export type AdminInviteStatus = "pending" | "consumed" | "expired" | "unknown";

interface InviteEntry {
  readonly id: string;
  tokenSha256: string | null;
  readonly expiresAtMs: number;
  state: "pending" | "consumed";
}

// Spec: docs/specs/01-auth-security.md#2.5 (AC-22, AC-28)
export class AdminInviteTracker {
  private entries: InviteEntry[] = [];

  create(nowMs: number): {
    readonly id: string;
    readonly token: string;
    readonly expiresAtMs: number;
  } {
    this.prune(nowMs);
    const pendingCount = this.entries.filter((e) => e.state === "pending").length;
    if (pendingCount >= DEVICE_AUTH_CONSTANTS.maxPendingInvites) {
      const oldestPendingIdx = this.entries.findIndex((e) => e.state === "pending");
      if (oldestPendingIdx !== -1) {
        this.entries.splice(oldestPendingIdx, 1);
      }
    }
    const id = randomBytes(16).toString("hex");
    const token = randomBytes(32).toString("base64url");
    const expiresAtMs = nowMs + DEVICE_AUTH_CONSTANTS.adminInviteTtlMs;
    this.entries.push({
      id,
      tokenSha256: sha256Hex(token),
      expiresAtMs,
      state: "pending",
    });
    return { id, token, expiresAtMs };
  }

  redeem(token: string, nowMs: number): boolean {
    if (typeof token !== "string" || token.trim().length === 0) {
      return false;
    }
    this.prune(nowMs);
    const candidateHash = Buffer.from(sha256Hex(token.trim()), "hex");
    const matched = this.entries.find((entry) => {
      if (entry.state !== "pending" || entry.tokenSha256 === null || entry.expiresAtMs <= nowMs) {
        return false;
      }
      const expected = Buffer.from(entry.tokenSha256, "hex");
      return (
        expected.byteLength === candidateHash.byteLength && timingSafeEqual(expected, candidateHash)
      );
    });
    if (matched === undefined) {
      return false;
    }
    // 消費済み状態は保持しつつハッシュを破棄し、同一トークンの二重消費を構造的に禁止する。
    matched.state = "consumed";
    matched.tokenSha256 = null;
    return true;
  }

  checkStatus(inviteId: string, nowMs: number): AdminInviteStatus {
    const entry = this.entries.find((e) => e.id === inviteId);
    if (entry === undefined) {
      return "unknown";
    }
    if (entry.state === "consumed") {
      return "consumed";
    }
    return nowMs >= entry.expiresAtMs ? "expired" : "pending";
  }

  clear(): void {
    this.entries = [];
  }

  private prune(nowMs: number): void {
    const retentionMs = DEVICE_AUTH_CONSTANTS.adminInviteTtlMs;
    this.entries = this.entries.filter((entry) => nowMs - entry.expiresAtMs < retentionMs);
  }
}
