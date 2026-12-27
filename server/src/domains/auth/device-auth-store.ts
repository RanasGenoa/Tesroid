import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  type AdminPairStateResponse,
  DEVICE_AUTH_CONSTANTS,
  type DeviceGateStatusResponse,
  type DeviceKind,
  normalizeDeviceName,
  type PairingRequestHint,
  type PairingState,
  type PendingPairingDto,
  type PublicDeviceRecord,
  transitionPairingState,
} from "@tesroid/shared";
import type { AtomicJsonStore, Clock, StructuredLogger } from "../../infra/index.js";
import {
  type DeviceAuthFile,
  generateCookieSecret,
  generateTrustToken,
  matchesSha256Hex,
  parseDeviceAuthFile,
  type StoredDeviceRecord,
  sha256Hex,
  toPublicDevice,
} from "./device-auth-persistence.js";
import { signDeviceCookie, verifyDeviceCookie } from "./device-cookie.js";
import { AuthDomainError } from "./errors.js";

interface PairingEntry {
  state: PairingState;
  claimed: boolean;
}

interface InviteEntry {
  readonly tokenSha256: string;
  readonly expiresAtMs: number;
}

export interface DeviceAuthStoreDeps {
  readonly clock: Clock;
  readonly store: AtomicJsonStore;
  readonly filePath: string;
  readonly logger: StructuredLogger;
}

function generatePairingCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

// Spec: docs/specs/01-auth-security.md#2.5 / docs/domain/auth-settings.md#4
export class DeviceAuthStore {
  private readonly deps: DeviceAuthStoreDeps;
  private enabled = false;
  private cookieSecret: string = generateCookieSecret();
  private devices = new Map<string, StoredDeviceRecord>();
  private pairings = new Map<string, PairingEntry>();
  private invites: InviteEntry[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  constructor(deps: DeviceAuthStoreDeps) {
    this.deps = deps;
  }

  async load(): Promise<void> {
    const raw = await this.deps.store.readJson<unknown>(this.deps.filePath).catch(() => null);
    if (raw === null) {
      // 既定 OFF かつ未作成時はディスク I/O を行わない。
      this.enabled = false;
      this.cookieSecret = generateCookieSecret();
      this.devices = new Map();
      return;
    }
    const parsed = parseDeviceAuthFile(raw);
    this.enabled = parsed.enabled;
    this.cookieSecret = parsed.cookieSecret;
    this.devices = new Map(parsed.devices.map((d) => [d.id, d]));
  }

  isGateEnabled(): boolean {
    return this.enabled;
  }

  getGateStatus(): DeviceGateStatusResponse {
    let adminCount = 0;
    let carCount = 0;
    for (const device of this.devices.values()) {
      if (device.kind === "admin") adminCount += 1;
      else carCount += 1;
    }
    return { enabled: this.enabled, adminCount, carCount };
  }

  async setGateEnabled(enabled: boolean): Promise<DeviceGateStatusResponse> {
    if (enabled && this.countByKind("admin") === 0) {
      throw new AuthDomainError(
        "ADMIN_DEVICE_REQUIRED",
        "Register at least one admin smartphone before enabling the device approval gate.",
        400,
      );
    }
    this.enabled = enabled;
    await this.persist();
    this.deps.logger.info("device_pairing_lifecycle", { action: "gate_toggled", enabled });
    return this.getGateStatus();
  }

  createAdminInvite(): { readonly token: string; readonly expiresAtMs: number } {
    const nowMs = this.deps.clock.nowMs();
    this.invites = this.invites.filter((entry) => entry.expiresAtMs > nowMs);
    while (this.invites.length >= DEVICE_AUTH_CONSTANTS.maxPendingInvites) {
      this.invites.shift();
    }
    const token = randomBytes(32).toString("base64url");
    const expiresAtMs = nowMs + DEVICE_AUTH_CONSTANTS.adminInviteTtlMs;
    this.invites.push({ tokenSha256: sha256Hex(token), expiresAtMs });
    this.deps.logger.info("device_pairing_lifecycle", { action: "invite_created" });
    return { token, expiresAtMs };
  }

  async redeemAdminInvite(
    token: string,
    rawName?: string,
  ): Promise<{ readonly device: PublicDeviceRecord; readonly cookieValue: string } | null> {
    if (typeof token !== "string" || token.trim().length === 0) {
      return null;
    }
    const nowMs = this.deps.clock.nowMs();
    this.invites = this.invites.filter((entry) => entry.expiresAtMs > nowMs);
    const candidateHash = Buffer.from(sha256Hex(token.trim()), "hex");
    const matchedIndex = this.invites.findIndex((entry) => {
      const expected = Buffer.from(entry.tokenSha256, "hex");
      return (
        expected.byteLength === candidateHash.byteLength && timingSafeEqual(expected, candidateHash)
      );
    });
    if (matchedIndex === -1) {
      return null;
    }
    this.invites.splice(matchedIndex, 1);

    const name = normalizeDeviceName(rawName) ?? "管理用スマホ";
    const record: StoredDeviceRecord = {
      id: randomUUID(),
      kind: "admin",
      name: name.length > 0 ? name : "管理用スマホ",
      pinless: false,
      createdAtMs: nowMs,
      lastSeenMs: nowMs,
      trustTokenSha256: null,
    };
    this.devices.set(record.id, record);
    await this.persist();
    this.deps.logger.info("device_pairing_lifecycle", { action: "invite_consumed" });
    return {
      device: toPublicDevice(record),
      cookieValue: signDeviceCookie(this.cookieSecret, "admin", record.id),
    };
  }

  startPairing(hint: PairingRequestHint): {
    readonly id: string;
    readonly code: string;
    readonly expiresAtMs: number;
  } {
    const nowMs = this.deps.clock.nowMs();
    this.prunePairings(nowMs);
    while (this.getPendingPairingCount() >= DEVICE_AUTH_CONSTANTS.maxPendingPairings) {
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
    this.deps.logger.info("device_pairing_lifecycle", { action: "pairing_started" });
    return { id, code, expiresAtMs };
  }

  checkPairingStatus(id: string): {
    readonly state: "pending" | "approved" | "rejected" | "expired" | "unknown";
    readonly cookieValue?: string;
  } {
    const entry = this.pairings.get(id);
    if (entry === undefined) {
      return { state: "unknown" };
    }
    const nowMs = this.deps.clock.nowMs();
    const { nextState } = transitionPairingState(entry.state, { type: "CHECK_EXPIRY", nowMs });
    entry.state = nextState;

    if (nextState.kind === "PENDING") {
      return { state: "pending" };
    }
    if (nextState.kind === "EXPIRED") {
      return { state: "expired" };
    }
    if (nextState.kind === "REJECTED") {
      return { state: "rejected" };
    }
    if (!entry.claimed && this.devices.has(nextState.deviceId)) {
      entry.claimed = true;
      return {
        state: "approved",
        cookieValue: signDeviceCookie(this.cookieSecret, "device", nextState.deviceId),
      };
    }
    return { state: "approved" };
  }

  async approvePairing(
    id: string,
    options?: { readonly name?: string; readonly pinless?: boolean },
  ): Promise<PublicDeviceRecord | null> {
    const entry = this.pairings.get(id);
    if (entry === undefined) {
      return null;
    }
    const nowMs = this.deps.clock.nowMs();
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

    const name = normalizeDeviceName(options?.name) ?? "";
    const record: StoredDeviceRecord = {
      id: deviceId,
      kind: "car",
      name,
      pinless: options?.pinless === true,
      createdAtMs: nowMs,
      lastSeenMs: nowMs,
      trustTokenSha256: null,
    };
    this.devices.set(record.id, record);
    await this.persist();
    this.deps.logger.info("device_pairing_lifecycle", { action: "pairing_approved" });
    return toPublicDevice(record);
  }

  rejectPairing(id: string): boolean {
    const entry = this.pairings.get(id);
    if (entry === undefined) {
      return false;
    }
    const { nextState, changed } = transitionPairingState(entry.state, {
      type: "REJECT",
      nowMs: this.deps.clock.nowMs(),
    });
    entry.state = nextState;
    if (!changed || nextState.kind !== "REJECTED") {
      return false;
    }
    this.deps.logger.info("device_pairing_lifecycle", { action: "pairing_rejected" });
    return true;
  }

  getAdminState(): AdminPairStateResponse {
    const nowMs = this.deps.clock.nowMs();
    this.prunePairings(nowMs);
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
    const devices = [...this.devices.values()].map(toPublicDevice);
    return { enabled: this.enabled, pending, devices };
  }

  verifyCarCookie(rawCookieValue: string | null | undefined): {
    readonly device: PublicDeviceRecord;
    readonly refreshedCookieValue: string;
  } | null {
    const id = verifyDeviceCookie(this.cookieSecret, "device", rawCookieValue);
    if (id === null) {
      return null;
    }
    const existing = this.devices.get(id);
    if (existing === undefined || existing.kind !== "car") {
      return null;
    }
    const updated: StoredDeviceRecord = { ...existing, lastSeenMs: this.deps.clock.nowMs() };
    this.devices.set(id, updated);
    return {
      device: toPublicDevice(updated),
      refreshedCookieValue: signDeviceCookie(this.cookieSecret, "device", id),
    };
  }

  verifyAdminCookie(rawCookieValue: string | null | undefined): PublicDeviceRecord | null {
    const id = verifyDeviceCookie(this.cookieSecret, "admin", rawCookieValue);
    if (id === null) {
      return null;
    }
    const existing = this.devices.get(id);
    if (existing === undefined || existing.kind !== "admin") {
      return null;
    }
    const updated: StoredDeviceRecord = { ...existing, lastSeenMs: this.deps.clock.nowMs() };
    this.devices.set(id, updated);
    return toPublicDevice(updated);
  }

  async updateDevice(
    deviceId: string,
    patch: { readonly name?: string; readonly pinless?: boolean },
  ): Promise<PublicDeviceRecord | null> {
    const existing = this.devices.get(deviceId);
    if (existing === undefined) {
      return null;
    }
    let nextName = existing.name;
    if (patch.name !== undefined) {
      const normalized = normalizeDeviceName(patch.name);
      if (normalized === null) {
        throw new AuthDomainError("INVALID_DEVICE_NAME", "Invalid device name.", 400);
      }
      nextName = normalized;
    }
    const nextPinless =
      existing.kind === "car" && typeof patch.pinless === "boolean"
        ? patch.pinless
        : existing.pinless;
    const updated: StoredDeviceRecord = {
      ...existing,
      name: nextName,
      pinless: nextPinless,
      // pinless を OFF に戻した場合は記憶トークンも破棄する。
      trustTokenSha256: nextPinless ? existing.trustTokenSha256 : null,
    };
    this.devices.set(deviceId, updated);
    await this.persist();
    return toPublicDevice(updated);
  }

  async revokeDevice(
    deviceId: string,
  ): Promise<{ readonly revoked: boolean; readonly kind?: DeviceKind }> {
    const existing = this.devices.get(deviceId);
    if (existing === undefined) {
      return { revoked: false };
    }
    if (existing.kind === "admin" && this.enabled && this.countByKind("admin") <= 1) {
      throw new AuthDomainError(
        "LAST_ADMIN_PROTECTED",
        "Disable the device approval gate before removing the last admin smartphone.",
        400,
      );
    }
    this.devices.delete(deviceId);
    await this.persist();
    this.deps.logger.info("device_pairing_lifecycle", { action: "device_revoked" });
    return { revoked: true, kind: existing.kind };
  }

  // Spec: docs/specs/01-auth-security.md#2.5 (AC-26)
  async issueDeviceTrust(deviceId: string): Promise<string | null> {
    const existing = this.devices.get(deviceId);
    if (existing === undefined || existing.kind !== "car" || !existing.pinless) {
      return null;
    }
    const token = generateTrustToken();
    this.devices.set(deviceId, { ...existing, trustTokenSha256: sha256Hex(token) });
    await this.persist();
    this.deps.logger.info("device_trust_lifecycle", { action: "issued" });
    return token;
  }

  // Spec: docs/specs/01-auth-security.md#2.5 (AC-26) — GET /api/status 用の無音判定
  isDeviceTrustEligible(deviceId: string, rawTrustToken: string | null | undefined): boolean {
    if (typeof rawTrustToken !== "string" || rawTrustToken.length === 0) {
      return false;
    }
    const existing = this.devices.get(deviceId);
    if (
      existing === undefined ||
      existing.kind !== "car" ||
      !existing.pinless ||
      existing.trustTokenSha256 === null
    ) {
      return false;
    }
    return matchesSha256Hex(rawTrustToken, existing.trustTokenSha256);
  }

  // Spec: docs/specs/01-auth-security.md#2.5 (AC-26, AC-27)
  verifyDeviceTrust(deviceId: string, rawTrustToken: string | null | undefined): boolean {
    const ok = this.isDeviceTrustEligible(deviceId, rawTrustToken);
    this.deps.logger.info("device_trust_lifecycle", { action: ok ? "verified" : "rejected" });
    return ok;
  }

  // Spec: docs/specs/01-auth-security.md#2.5 (AC-26) — PIN 変更時の全端末記憶トークン失効
  async revokeAllDeviceTrust(): Promise<void> {
    let changed = false;
    for (const [id, device] of this.devices) {
      if (device.trustTokenSha256 !== null) {
        this.devices.set(id, { ...device, trustTokenSha256: null });
        changed = true;
      }
    }
    if (!changed) {
      return;
    }
    await this.persist();
    this.deps.logger.info("device_trust_lifecycle", { action: "revoked_all" });
  }

  private countByKind(kind: DeviceKind): number {
    let count = 0;
    for (const device of this.devices.values()) {
      if (device.kind === kind) count += 1;
    }
    return count;
  }

  private getPendingPairingCount(): number {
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

  private prunePairings(nowMs: number): void {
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
        entry.claimed &&
        nowMs - nextState.approvedAtMs > terminalRetentionMs
      ) {
        this.pairings.delete(id);
      }
    }
  }

  private persist(): Promise<void> {
    const payload: DeviceAuthFile = {
      version: 1,
      enabled: this.enabled,
      cookieSecret: this.cookieSecret,
      devices: [...this.devices.values()],
    };
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(() => this.deps.store.writeJsonAtomic(this.deps.filePath, payload));
    return this.writeChain;
  }
}
