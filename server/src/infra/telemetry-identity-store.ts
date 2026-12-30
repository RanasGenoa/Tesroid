import type { AtomicJsonStore } from "./atomic-store.js";

export interface StoredTelemetryIdentity {
  readonly instanceId: string;
  readonly publicKeyB64: string;
  readonly privateKeyPem: string;
  readonly enrolledAt: string;
}

function isValidIdentity(value: unknown): value is StoredTelemetryIdentity {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.instanceId === "string" &&
    rec.instanceId.length > 0 &&
    typeof rec.publicKeyB64 === "string" &&
    rec.publicKeyB64.length > 0 &&
    typeof rec.privateKeyPem === "string" &&
    rec.privateKeyPem.length > 0 &&
    typeof rec.enrolledAt === "string"
  );
}

// Spec: docs/specs/08-observability.md#2.4 (AC-19)
export class NodeTelemetryIdentityStore {
  private readonly store: AtomicJsonStore;
  private readonly filePath: string;

  constructor(deps: { readonly store: AtomicJsonStore; readonly filePath: string }) {
    this.store = deps.store;
    this.filePath = deps.filePath;
  }

  async load(): Promise<StoredTelemetryIdentity | null> {
    try {
      const parsed = await this.store.readJson<unknown>(this.filePath);
      return isValidIdentity(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async save(identity: StoredTelemetryIdentity): Promise<void> {
    await this.store.writeJsonAtomic(this.filePath, identity);
  }

  async clear(): Promise<void> {
    await this.store.remove(this.filePath);
  }
}

export interface TelemetryReportingConfigStorePort {
  loadEnabled(): Promise<boolean>;
  saveEnabled(enabled: boolean): Promise<void>;
}

interface StoredTelemetryReportingConfig {
  readonly enabled: boolean;
  readonly updatedAt: string;
}

// Spec: docs/specs/07-ui-hud-settings.md (AC-35) — サーバー側設定ストア永続化（localStorage 不使用）
export class NodeTelemetryReportingConfigStore implements TelemetryReportingConfigStorePort {
  private readonly store: AtomicJsonStore;
  private readonly filePath: string;

  constructor(deps: { readonly store: AtomicJsonStore; readonly filePath: string }) {
    this.store = deps.store;
    this.filePath = deps.filePath;
  }

  async loadEnabled(): Promise<boolean> {
    try {
      const parsed = await this.store.readJson<unknown>(this.filePath);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        typeof (parsed as { enabled?: unknown }).enabled === "boolean"
      ) {
        return (parsed as { enabled: boolean }).enabled;
      }
      return false;
    } catch {
      return false;
    }
  }

  async saveEnabled(enabled: boolean): Promise<void> {
    const record: StoredTelemetryReportingConfig = {
      enabled,
      updatedAt: new Date().toISOString(),
    };
    await this.store.writeJsonAtomic(this.filePath, record);
  }
}
