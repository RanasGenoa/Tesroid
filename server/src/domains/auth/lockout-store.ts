import { AUTH_SECURITY_CONSTANTS, type AuthLockoutStatus } from "@tesroid/shared";
import type {
  AtomicJsonStore,
  Clock,
  ProcessExitPort,
  StructuredLogger,
  TimerHandle,
} from "../../infra/index.js";
import type { LockoutRecord } from "./ports.js";

export interface LockoutManagerDeps {
  readonly clock: Clock;
  readonly store: AtomicJsonStore;
  readonly filePath: string;
  readonly processExit: ProcessExitPort;
  readonly logger?: StructuredLogger;
}

const LOCKOUT_RECOVERY_ACTION =
  "Delete lockout.json from the persistent data volume and restart the container.";

const INITIAL_LOCKOUT_RECORD: LockoutRecord = {
  consecutiveFailures: 0,
  isLocked: false,
  lastFailureAt: null,
};

type ParsedLastFailureAt =
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false };

function parseLastFailureAt(obj: Record<string, unknown>): ParsedLastFailureAt {
  if (obj.lastFailureAt !== undefined) {
    if (obj.lastFailureAt === null || typeof obj.lastFailureAt === "string") {
      return { ok: true, value: obj.lastFailureAt };
    }
    return { ok: false };
  }

  const ts = obj.lastFailureTimestamp;
  if (typeof ts !== "number" || !Number.isSafeInteger(ts) || ts < 0) {
    return { ok: false };
  }
  if (ts === 0) {
    return { ok: true, value: null };
  }
  const parsedDate = new Date(ts);
  if (Number.isNaN(parsedDate.getTime())) {
    return { ok: false };
  }
  return { ok: true, value: parsedDate.toISOString() };
}

function parseLockoutRecord(raw: unknown): LockoutRecord | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.consecutiveFailures !== "number" ||
    !Number.isInteger(obj.consecutiveFailures) ||
    obj.consecutiveFailures < 0 ||
    typeof obj.isLocked !== "boolean"
  ) {
    return null;
  }
  const lastFailureAt = parseLastFailureAt(obj);
  if (!lastFailureAt.ok) {
    return null;
  }
  return {
    consecutiveFailures: obj.consecutiveFailures,
    isLocked: obj.isLocked,
    lastFailureAt: lastFailureAt.value,
  };
}

export class LockoutManager {
  private readonly deps: LockoutManagerDeps;
  private record: LockoutRecord = { ...INITIAL_LOCKOUT_RECORD };
  private shutdownTimer: TimerHandle | null = null;

  // Spec: docs/specs/01-auth-security.md#2.2
  constructor(deps: LockoutManagerDeps) {
    this.deps = deps;
  }

  private exitWithStartupError(
    reason: "lockout_read_error" | "lockout_invalid_schema" | "lockout_active",
    details?: { readonly consecutiveFailures?: number; readonly isLocked?: boolean },
  ): never {
    this.deps.logger?.info("auth_lockout_startup_blocked", {
      level: "error",
      reason,
      filePath: this.deps.filePath,
      consecutiveFailures: details?.consecutiveFailures ?? null,
      isLocked: details?.isLocked ?? null,
      recovery: LOCKOUT_RECOVERY_ACTION,
    });
    this.deps.processExit.exit(1);
  }

  // Spec: docs/specs/01-auth-security.md#2.2
  async loadAndAssertUnlocked(): Promise<LockoutRecord> {
    let raw: unknown;
    try {
      raw = await this.deps.store.readJson<unknown>(this.deps.filePath);
    } catch {
      // Fail-closed: treat unreadable or corrupted lockout state as locked.
      this.record = {
        consecutiveFailures: AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures,
        isLocked: true,
        lastFailureAt: null,
      };
      this.exitWithStartupError("lockout_read_error");
    }

    if (raw === null) {
      this.record = { ...INITIAL_LOCKOUT_RECORD };
      return { ...this.record };
    }

    const parsed = parseLockoutRecord(raw);
    if (parsed === null) {
      this.record = {
        consecutiveFailures: AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures,
        isLocked: true,
        lastFailureAt: null,
      };
      this.exitWithStartupError("lockout_invalid_schema");
    }

    this.record = parsed;
    if (
      parsed.isLocked ||
      parsed.consecutiveFailures >= AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures
    ) {
      this.exitWithStartupError("lockout_active", {
        consecutiveFailures: parsed.consecutiveFailures,
        isLocked: parsed.isLocked,
      });
    }

    return { ...this.record };
  }

  // Spec: docs/specs/01-auth-security.md#2.2
  getStatus(): AuthLockoutStatus {
    const max = AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures;
    return {
      consecutiveFailures: this.record.consecutiveFailures,
      isLocked: this.record.isLocked,
      remainingAttempts: Math.max(0, max - this.record.consecutiveFailures),
      lastFailureAt: this.record.lastFailureAt,
    };
  }

  // Spec: docs/specs/01-auth-security.md#2.2
  async recordFailure(): Promise<AuthLockoutStatus> {
    const max = AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures;
    const nextFailures = Math.min(max, this.record.consecutiveFailures + 1);
    const nextRecord: LockoutRecord = {
      consecutiveFailures: nextFailures,
      isLocked: nextFailures >= max,
      lastFailureAt: new Date(this.deps.clock.nowMs()).toISOString(),
    };
    this.record = nextRecord;
    await this.deps.store.writeJsonAtomic(this.deps.filePath, nextRecord);
    return this.getStatus();
  }

  // Spec: docs/specs/01-auth-security.md#2.2
  async reset(): Promise<void> {
    const nextRecord: LockoutRecord = { ...INITIAL_LOCKOUT_RECORD };
    this.record = nextRecord;
    await this.deps.store.writeJsonAtomic(this.deps.filePath, nextRecord);
  }

  // Spec: docs/specs/01-auth-security.md#2.2
  async triggerLockoutShutdown(): Promise<void> {
    if (this.shutdownTimer !== null) {
      return;
    }
    this.shutdownTimer = this.deps.clock.setTimeout(() => {
      this.shutdownTimer = null;
      this.deps.processExit.exit(1);
    }, AUTH_SECURITY_CONSTANTS.lockoutShutdownDelayMs);
  }
}
