import { randomUUID } from "node:crypto";
import {
  type AdminPairStateResponse,
  type DeviceGateStatusResponse,
  type DeviceKind,
  normalizeDeviceName,
  type PairingRequestHint,
  type PublicDeviceRecord,
} from "@tesroid/shared";
import type { AtomicJsonStore, Clock, StructuredLogger } from "../../infra/index.js";
import { type AdminInviteStatus, AdminInviteTracker } from "./device-auth-invites.js";
import { DevicePairingTracker } from "./device-auth-pairing.js";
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

export interface DeviceAuthStoreDeps {
  readonly clock: Clock;
  readonly store: AtomicJsonStore;
  readonly filePath: string;
  readonly logger: StructuredLogger;
}

// Spec: docs/specs/01-auth-security.md#2.5 / docs/domain/auth-settings.md#4
export class DeviceAuthStore {
  private readonly deps: DeviceAuthStoreDeps;
  private enabled = false;
  private cookieSecret: string = generateCookieSecret();
  private devices = new Map<string, StoredDeviceRecord>();
  private readonly pairingTracker = new DevicePairingTracker();
  private readonly inviteTracker = new AdminInviteTracker();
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
        "Register at least one admin smartphone before enabling device authentication.",
        400,
      );
    }
    if (enabled && this.countByKind("car") === 0) {
      throw new AuthDomainError(
        "CAR_DEVICE_REQUIRED",
        "Register at least one approved car device before enabling device authentication.",
        400,
      );
    }
    if (!enabled) {
      this.enabled = false;
      this.devices.clear();
      this.cookieSecret = generateCookieSecret();
      this.pairingTracker.clear();
      this.inviteTracker.clear();
      await this.persist();
      this.deps.logger.info("device_pairing_lifecycle", { action: "gate_disabled_reset" });
      this.deps.logger.info("device_pairing_lifecycle", { action: "gate_toggled", enabled: false });
      return this.getGateStatus();
    }
    this.enabled = true;
    await this.persist();
    this.deps.logger.info("device_pairing_lifecycle", { action: "gate_toggled", enabled: true });
    return this.getGateStatus();
  }

  createAdminInvite(): {
    readonly id: string;
    readonly token: string;
    readonly expiresAtMs: number;
  } {
    const invite = this.inviteTracker.create(this.deps.clock.nowMs());
    this.deps.logger.info("device_pairing_lifecycle", { action: "invite_created" });
    return invite;
  }

  checkAdminInviteStatus(inviteId: string): AdminInviteStatus {
    return this.inviteTracker.checkStatus(inviteId, this.deps.clock.nowMs());
  }

  async completeOnboarding(options: {
    readonly existingCarDeviceId?: string | null;
    readonly name?: string;
    readonly pinless?: boolean;
  }): Promise<{
    readonly gate: DeviceGateStatusResponse;
    readonly device: PublicDeviceRecord;
    readonly deviceCookieValue: string;
    readonly trustToken: string | null;
  }> {
    if (this.countByKind("admin") === 0) {
      throw new AuthDomainError(
        "ADMIN_DEVICE_REQUIRED",
        "Register at least one admin smartphone before enabling device authentication.",
        400,
      );
    }
    const rawName = options.name;
    let deviceName = "車載ブラウザ";
    if (rawName !== undefined) {
      const normalized = normalizeDeviceName(rawName);
      if (normalized === null) {
        throw new AuthDomainError("INVALID_DEVICE_NAME", "Invalid device name.", 400);
      }
      deviceName = normalized.length > 0 ? normalized : "車載ブラウザ";
    }

    const nowMs = this.deps.clock.nowMs();
    const pinless = options.pinless === true;
    const trustToken = pinless ? generateTrustToken() : null;
    const existing =
      typeof options.existingCarDeviceId === "string"
        ? this.devices.get(options.existingCarDeviceId)
        : undefined;
    const record: StoredDeviceRecord =
      existing !== undefined && existing.kind === "car"
        ? {
            ...existing,
            name: deviceName,
            pinless,
            lastSeenMs: nowMs,
            trustTokenSha256: trustToken !== null ? sha256Hex(trustToken) : null,
          }
        : {
            id: randomUUID(),
            kind: "car",
            name: deviceName,
            pinless,
            createdAtMs: nowMs,
            lastSeenMs: nowMs,
            trustTokenSha256: trustToken !== null ? sha256Hex(trustToken) : null,
          };

    this.devices.set(record.id, record);
    this.enabled = true;
    await this.persist();
    this.deps.logger.info("device_pairing_lifecycle", { action: "onboarding_completed" });
    this.deps.logger.info("device_pairing_lifecycle", { action: "gate_toggled", enabled: true });
    if (trustToken !== null) {
      this.deps.logger.info("device_trust_lifecycle", { action: "issued" });
    }
    return {
      gate: this.getGateStatus(),
      device: toPublicDevice(record),
      deviceCookieValue: signDeviceCookie(this.cookieSecret, "device", record.id),
      trustToken,
    };
  }

  async redeemAdminInvite(
    token: string,
    rawName?: string,
  ): Promise<{ readonly device: PublicDeviceRecord; readonly cookieValue: string } | null> {
    const nowMs = this.deps.clock.nowMs();
    if (!this.inviteTracker.redeem(token, nowMs)) {
      return null;
    }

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
    const started = this.pairingTracker.start(hint, this.deps.clock.nowMs());
    this.deps.logger.info("device_pairing_lifecycle", { action: "pairing_started" });
    return started;
  }

  hasApprovedCarDevice(deviceId: string): boolean {
    const dev = this.devices.get(deviceId);
    return dev !== undefined && dev.kind === "car";
  }

  checkPairingStatus(
    id: string,
    currentCarDeviceId?: string | null,
  ): {
    readonly state: "pending" | "approved" | "rejected" | "expired" | "unknown";
    readonly cookieValue?: string;
  } {
    const result = this.pairingTracker.checkStatus(
      id,
      this.deps.clock.nowMs(),
      (deviceId) => this.hasApprovedCarDevice(deviceId),
      currentCarDeviceId,
    );
    if (result.approvedDeviceId !== undefined) {
      return {
        state: "approved",
        cookieValue: signDeviceCookie(this.cookieSecret, "device", result.approvedDeviceId),
      };
    }
    return { state: result.state };
  }

  async approvePairing(
    id: string,
    options?: { readonly name?: string; readonly pinless?: boolean },
  ): Promise<PublicDeviceRecord | null> {
    const nowMs = this.deps.clock.nowMs();
    const deviceId = this.pairingTracker.approve(id, nowMs);
    if (deviceId === null) {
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
    if (!this.pairingTracker.reject(id, this.deps.clock.nowMs())) {
      return false;
    }
    this.deps.logger.info("device_pairing_lifecycle", { action: "pairing_rejected" });
    return true;
  }

  getAdminState(): AdminPairStateResponse {
    const pending = this.pairingTracker.listPending(this.deps.clock.nowMs());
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
    const hadTrust = existing.trustTokenSha256 !== null;
    const updated: StoredDeviceRecord = {
      ...existing,
      name: nextName,
      pinless: nextPinless,
      // pinless を OFF に戻した場合は記憶トークンも破棄する。
      trustTokenSha256: nextPinless ? existing.trustTokenSha256 : null,
    };
    this.devices.set(deviceId, updated);
    await this.persist();
    if (hadTrust && !nextPinless) {
      this.deps.logger.info("device_trust_lifecycle", { action: "revoked" });
    }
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
    const hadTrust = existing.trustTokenSha256 !== null;
    this.devices.delete(deviceId);
    await this.persist();
    this.deps.logger.info("device_pairing_lifecycle", { action: "device_revoked" });
    if (hadTrust) {
      this.deps.logger.info("device_trust_lifecycle", { action: "revoked" });
    }
    return { revoked: true, kind: existing.kind };
  }

  // Spec: docs/specs/01-auth-security.md#2.5 (AC-26, AC-29)
  async issueDeviceTrust(deviceId: string): Promise<string | null> {
    if (!this.enabled) {
      return null;
    }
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

  // Spec: docs/specs/01-auth-security.md#2.5 (AC-26, AC-29) — GET /api/status 用の無音判定
  isDeviceTrustEligible(deviceId: string, rawTrustToken: string | null | undefined): boolean {
    if (!this.enabled) {
      return false;
    }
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

  // Spec: docs/specs/01-auth-security.md#2.5 (AC-26, AC-27, AC-29)
  verifyDeviceTrust(deviceId: string, rawTrustToken: string | null | undefined): boolean {
    if (!this.enabled) {
      return false;
    }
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
