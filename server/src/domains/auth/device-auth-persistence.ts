import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { normalizeDeviceName, type PublicDeviceRecord } from "@tesroid/shared";

export interface StoredDeviceRecord extends PublicDeviceRecord {
  readonly trustTokenSha256: string | null;
}

export interface DeviceAuthFile {
  readonly version: 1;
  readonly enabled: boolean;
  readonly cookieSecret: string;
  readonly devices: readonly StoredDeviceRecord[];
}

export const HEX_64_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function generateTrustToken(): string {
  return randomBytes(32).toString("base64url");
}

export function matchesSha256Hex(raw: string, expectedHex: string): boolean {
  const expected = Buffer.from(expectedHex, "hex");
  const candidate = Buffer.from(sha256Hex(raw), "hex");
  return expected.byteLength === candidate.byteLength && timingSafeEqual(expected, candidate);
}

export function generateCookieSecret(): string {
  return randomBytes(32).toString("hex");
}

export function toPublicDevice(record: StoredDeviceRecord): PublicDeviceRecord {
  return {
    id: record.id,
    kind: record.kind,
    name: record.name,
    pinless: record.pinless,
    createdAtMs: record.createdAtMs,
    lastSeenMs: record.lastSeenMs,
  };
}

function parseStoredDevice(raw: unknown): StoredDeviceRecord | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const entry = raw as Partial<StoredDeviceRecord>;
  if (
    typeof entry.id !== "string" ||
    !UUID_PATTERN.test(entry.id) ||
    (entry.kind !== "car" && entry.kind !== "admin") ||
    typeof entry.name !== "string" ||
    typeof entry.pinless !== "boolean" ||
    typeof entry.createdAtMs !== "number" ||
    !Number.isFinite(entry.createdAtMs) ||
    typeof entry.lastSeenMs !== "number" ||
    !Number.isFinite(entry.lastSeenMs)
  ) {
    return null;
  }
  const trustTokenSha256 =
    typeof entry.trustTokenSha256 === "string" && HEX_64_PATTERN.test(entry.trustTokenSha256)
      ? entry.trustTokenSha256
      : null;
  return {
    id: entry.id,
    kind: entry.kind,
    name: normalizeDeviceName(entry.name) ?? "",
    pinless: entry.pinless,
    createdAtMs: entry.createdAtMs,
    lastSeenMs: entry.lastSeenMs,
    trustTokenSha256,
  };
}

export function parseDeviceAuthFile(raw: unknown): {
  enabled: boolean;
  cookieSecret: string;
  devices: StoredDeviceRecord[];
} {
  if (typeof raw !== "object" || raw === null) {
    return { enabled: false, cookieSecret: generateCookieSecret(), devices: [] };
  }
  const parsed = raw as Partial<DeviceAuthFile>;
  const cookieSecret =
    typeof parsed.cookieSecret === "string" && HEX_64_PATTERN.test(parsed.cookieSecret)
      ? parsed.cookieSecret
      : generateCookieSecret();
  const devices: StoredDeviceRecord[] = [];
  if (Array.isArray(parsed.devices)) {
    for (const item of parsed.devices) {
      const record = parseStoredDevice(item);
      if (record !== null) {
        devices.push(record);
      }
    }
  }
  const hasAdmin = devices.some((d) => d.kind === "admin");
  return {
    enabled: parsed.enabled === true && hasAdmin,
    cookieSecret,
    devices,
  };
}
