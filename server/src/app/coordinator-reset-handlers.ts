import { AUTH_SECURITY_CONSTANTS, type SystemResetResponse, WS_CLOSE_CODE } from "@tesroid/shared";
import type { AuthServicePort, PinCheckResult } from "../domains/auth/ports.js";
import type { BrowserControlPort } from "../domains/browser/ports.js";
import type { EncoderControlPort } from "../domains/encoder/ports.js";
import type { SessionServicePort } from "../domains/session/ports.js";
import {
  detectLegacyData,
  type LegacyDataStatus,
  NO_LEGACY_DATA,
  wipeTesroidDataDirectory,
} from "../domains/settings/factory-reset.js";
import type { SettingsRepository } from "../domains/settings/ports.js";
import type {
  Clock,
  DataDirectoryPort,
  ProcessExitPort,
  StructuredLogger,
  TimerHandle,
} from "../infra/index.js";

export type ResetHandlerResult =
  | { readonly ok: true; readonly response: SystemResetResponse }
  | {
      readonly ok: false;
      readonly statusCode: 400 | 401 | 403 | 409;
      readonly code: string;
      readonly error: string;
      readonly remainingAttempts?: number;
    };

export interface ResetHandlersDeps {
  readonly clock: Clock;
  readonly dataDir: DataDirectoryPort;
  readonly processExit: ProcessExitPort;
  readonly settings: SettingsRepository;
  readonly auth: AuthServicePort;
  readonly session: SessionServicePort;
  readonly browser: BrowserControlPort;
  readonly encoder: EncoderControlPort;
  readonly logger: StructuredLogger;
  readonly onBeforeProcessExit?: () => Promise<void>;
}

const PIN_CHECK_MESSAGES = {
  EMPTY_PIN: "PIN is required",
  NOT_SETUP: "Initial setup has not been completed",
  INVALID_PIN: "Invalid PIN",
  LOCKED: "Authentication locked due to too many failed attempts",
} as const;

function mapPinFailure(result: Extract<PinCheckResult, { ok: false }>): ResetHandlerResult {
  return {
    ok: false,
    statusCode: result.statusCode,
    code: result.reason,
    error: PIN_CHECK_MESSAGES[result.reason],
    remainingAttempts: result.remainingAttempts,
  };
}

// Spec: docs/specs/01-auth-security.md#2.4 (AC-13, AC-14, AC-15)
export class SystemResetHandlers {
  private readonly deps: ResetHandlersDeps;
  private legacyStatus: LegacyDataStatus = NO_LEGACY_DATA;
  private restartTimer: TimerHandle | null = null;
  private resetInProgress = false;

  constructor(deps: ResetHandlersDeps) {
    this.deps = deps;
  }

  async detectLegacyAtStartup(): Promise<LegacyDataStatus> {
    this.legacyStatus = await detectLegacyData(this.deps.dataDir);
    if (this.legacyStatus.legacyDataDetected) {
      this.deps.logger.info("system_reset_lifecycle", {
        phase: "legacy_detected",
        legacyPinRequired: this.legacyStatus.legacyPinRequired,
      });
    }
    return this.legacyStatus;
  }

  getLegacyStatus(): LegacyDataStatus {
    return this.legacyStatus;
  }

  async resetLegacyData(pin: string | undefined): Promise<ResetHandlerResult> {
    if (!this.legacyStatus.legacyDataDetected) {
      return {
        ok: false,
        statusCode: 409,
        code: "LEGACY_DATA_NOT_DETECTED",
        error: "No legacy V0.X data detected",
      };
    }

    if (this.legacyStatus.legacyPinRequired) {
      const checked = await this.deps.auth.verifyPinAgainstHash(
        typeof pin === "string" ? pin : "",
        this.legacyStatus.legacyPinHash,
      );
      if (!checked.ok) {
        return mapPinFailure(checked);
      }
    }

    return this.executeWipeAndScheduleRestart(false);
  }

  async factoryReset(pin: string | undefined): Promise<ResetHandlerResult> {
    const currentSettings = this.deps.settings.getCurrent();
    if (!currentSettings.isSetupCompleted || currentSettings.pinHash === null) {
      return {
        ok: false,
        statusCode: 409,
        code: "NOT_SETUP",
        error: "Initial setup has not been completed",
      };
    }

    const checked = await this.deps.auth.verifyPinAgainstHash(
      typeof pin === "string" ? pin : "",
      currentSettings.pinHash,
    );
    if (!checked.ok) {
      return mapPinFailure(checked);
    }

    return this.executeWipeAndScheduleRestart(true);
  }

  private async executeWipeAndScheduleRestart(
    stopActiveSubsystems: boolean,
  ): Promise<ResetHandlerResult> {
    if (this.resetInProgress) {
      return {
        ok: false,
        statusCode: 409,
        code: "RESET_IN_PROGRESS",
        error: "System reset is already in progress",
      };
    }
    this.resetInProgress = true;

    try {
      this.deps.auth.revokeAllTokens();
      if (stopActiveSubsystems) {
        for (const client of this.deps.session.getAllSessions()) {
          client.transport.close(WS_CLOSE_CODE.NORMAL, "Factory reset in progress");
        }
        await Promise.allSettled([
          Promise.resolve().then(() => this.deps.encoder.stopAll()),
          Promise.resolve().then(() => this.deps.browser.stop()),
        ]);
      }

      await wipeTesroidDataDirectory(this.deps.dataDir);
      this.legacyStatus = NO_LEGACY_DATA;
      this.deps.logger.info("system_reset_lifecycle", {
        phase: "data_wiped_restarting",
        stopActiveSubsystems,
      });

      this.restartTimer = this.deps.clock.setTimeout(() => {
        this.restartTimer = null;
        if (this.deps.onBeforeProcessExit === undefined) {
          this.deps.processExit.exit(0);
          return;
        }
        void Promise.resolve(this.deps.onBeforeProcessExit())
          .catch(() => undefined)
          .finally(() => {
            this.deps.processExit.exit(0);
          });
      }, AUTH_SECURITY_CONSTANTS.lockoutShutdownDelayMs);

      return {
        ok: true,
        response: { ok: true, restarting: true },
      };
    } catch (error) {
      this.resetInProgress = false;
      throw error;
    }
  }

  cancelPendingRestart(): void {
    if (this.restartTimer !== null) {
      this.deps.clock.clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }
}
