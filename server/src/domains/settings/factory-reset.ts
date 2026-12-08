import { FACTORY_RESET_DATA_ENTRIES } from "@tesroid/shared";
import type { DataDirectoryPort } from "../../infra/index.js";

const BCRYPT_HASH_PREFIX = /^\$2[aby]\$\d{2}\$/;

export interface LegacyDataStatus {
  readonly legacyDataDetected: boolean;
  readonly legacyPinRequired: boolean;
  readonly legacyPinHash: string | null;
}

export const NO_LEGACY_DATA: LegacyDataStatus = {
  legacyDataDetected: false,
  legacyPinRequired: false,
  legacyPinHash: null,
};

function extractLegacyPinHash(rawConfigJson: string | null): string | null {
  if (rawConfigJson === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(rawConfigJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (record.isSetupCompleted !== true || typeof record.pinHash !== "string") {
      return null;
    }
    const trimmed = record.pinHash.trim();
    return BCRYPT_HASH_PREFIX.test(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

// Spec: docs/specs/01-auth-security.md#2.4 (AC-13)
export async function detectLegacyData(dataDir: DataDirectoryPort): Promise<LegacyDataStatus> {
  if (await dataDir.exists("settings.json")) {
    return NO_LEGACY_DATA;
  }

  const [hasLegacyConfig, hasLegacyProfile] = await Promise.all([
    dataDir.exists("config.json"),
    dataDir.exists("browser-profile"),
  ]);

  if (!hasLegacyConfig && !hasLegacyProfile) {
    return NO_LEGACY_DATA;
  }

  const legacyPinHash = hasLegacyConfig
    ? extractLegacyPinHash(await dataDir.readText("config.json"))
    : null;

  return {
    legacyDataDetected: true,
    legacyPinRequired: legacyPinHash !== null,
    legacyPinHash,
  };
}

// Spec: docs/specs/01-auth-security.md#2.4 (AC-14, AC-15)
export async function wipeTesroidDataDirectory(dataDir: DataDirectoryPort): Promise<void> {
  for (const entry of FACTORY_RESET_DATA_ENTRIES) {
    await dataDir.removeEntry(entry);
  }
}
