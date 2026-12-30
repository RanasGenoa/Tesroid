// ServerCoordinator — app 配線層の薄い facade（docs/domain/streaming.md §1 準拠）。
// WS open / binary / close のハンドオーバ、REST/WS API 表面、跨ドメイン saga の呼出、
// dispose の固定順序 fan-out のみを持つ。遷移条件・占有率・pacing 判断は該当ドメインが所有し、
// 本 facade はセレクタ照会と Port 転送のみを行う。
import type {
  HealthResponse,
  PowerActionResult,
  PublicAppSettings,
  SettingsUpdateInput,
  SetupRequestInput,
  SystemStatusResponse,
} from "@tesroid/shared";
import type { AuthServicePort, DeviceAuthPort } from "../domains/auth/ports.js";
import type { BrowserControlPort } from "../domains/browser/ports.js";
import type { EncodedMediaPacket, EncoderControlPort } from "../domains/encoder/ports.js";
import type { MetricsServicePort, TelemetryServicePort } from "../domains/observability/ports.js";
import { StatsWindow } from "../domains/observability/stats-window.js";
import type { TelemetryReporter } from "../domains/observability/telemetry-reporter.js";
import type { PowerControllerPort } from "../domains/power/ports.js";
import type {
  SessionConnectionId,
  SessionServicePort,
  SessionTransportPort,
} from "../domains/session/ports.js";
import { SettingsDomainError } from "../domains/settings/errors.js";
import type { SettingsRepository } from "../domains/settings/ports.js";
import type { StreamingControlPort, StreamingLifecyclePort } from "../domains/streaming/ports.js";
import type {
  Clock,
  DataDirectoryPort,
  ProcessExitPort,
  ServerEnvConfig,
  StructuredLogger,
  TelemetryReportingConfigStorePort,
  TimerHandle,
} from "../infra/index.js";
import { type ResetHandlerResult, SystemResetHandlers } from "./coordinator-reset-handlers.js";
import { ResizeController } from "./coordinator-resize.js";
import { AppSagas } from "./coordinator-saga.js";
import { SettingsHandlers } from "./coordinator-settings-handlers.js";
import { WsHandlers } from "./coordinator-ws-handlers.js";

export interface CoordinatorDeps {
  readonly clock: Clock;
  readonly env: ServerEnvConfig;
  readonly dataDir: DataDirectoryPort;
  readonly processExit: ProcessExitPort;
  readonly settings: SettingsRepository;
  readonly auth: AuthServicePort;
  readonly deviceAuth?: DeviceAuthPort;
  readonly session: SessionServicePort;
  readonly browser: BrowserControlPort;
  readonly encoder: EncoderControlPort;
  readonly streaming: StreamingControlPort;
  readonly power: PowerControllerPort;
  readonly metrics: MetricsServicePort;
  readonly telemetry: TelemetryServicePort;
  readonly telemetryReporter?: TelemetryReporter;
  readonly telemetryReportingConfig?: TelemetryReportingConfigStorePort;
  readonly onCheckEncoderFallback?: () => void;
  readonly logger: StructuredLogger;
}

const TELEMETRY_HEARTBEAT_CHECK_INTERVAL_MS = 15 * 60 * 1000;

export class ServerCoordinator implements StreamingLifecyclePort {
  private readonly deps: CoordinatorDeps;
  private readonly startedAtMonotonicMs: number;
  // この経路は PowerService の直列化キューを介さないため、単一実行ガードがなければ
  // エンコーダ停止/起動が並行インターリーブし streamEpoch が二重進行する。
  private inFlightInteractiveReset: Promise<void> | null = null;
  private telemetryHeartbeatTimer: TimerHandle | null = null;

  private readonly stats: StatsWindow;
  private readonly resize: ResizeController;
  private readonly saga: AppSagas;
  private readonly settingsHandlers: SettingsHandlers;
  private readonly resetHandlers: SystemResetHandlers;
  private readonly ws: WsHandlers;

  // Spec: docs/architecture.md#1.2
  constructor(deps: CoordinatorDeps) {
    this.deps = deps;
    this.startedAtMonotonicMs = deps.clock.monotonicMs();

    this.saga = new AppSagas(deps);
    this.resize = new ResizeController(deps);
    this.stats = new StatsWindow(deps);
    this.resetHandlers = new SystemResetHandlers({
      clock: deps.clock,
      dataDir: deps.dataDir,
      processExit: deps.processExit,
      settings: deps.settings,
      auth: deps.auth,
      session: deps.session,
      browser: deps.browser,
      encoder: deps.encoder,
      logger: deps.logger,
    });
    this.settingsHandlers = new SettingsHandlers({
      settings: deps.settings,
      auth: deps.auth,
      deviceAuth: deps.deviceAuth,
      session: deps.session,
      streaming: deps.streaming,
      power: deps.power,
      browser: deps.browser,
      encoder: deps.encoder,
      allowFileUrl: deps.env.allowFileUrl,
      realignToMaxSize: (maxSize) => this.resize.realignToMaxSize(maxSize),
    });
    this.ws = new WsHandlers({
      clock: deps.clock,
      settings: deps.settings,
      deviceAuth: deps.deviceAuth,
      session: deps.session,
      browser: deps.browser,
      streaming: deps.streaming,
      power: deps.power,
      telemetry: deps.telemetry,
      logger: deps.logger,
      recordViewport: (width, height, dprX100) =>
        this.resize.recordRawViewport(width, height, dprX100),
      alignViewport: (width, height, dprX100, maxSize) =>
        this.resize.alignReported(width, height, dprX100, maxSize),
      scheduleResize: (aligned) => this.resize.schedule(aligned),
      resetDualEncoderPipeline: () => this.saga.resetDualEncoderPipeline(),
      recordMetricsSample: (sample) => {
        deps.metrics.recordSample(sample);
        deps.onCheckEncoderFallback?.();
        if (deps.telemetryReporter?.isEffectiveEnabled()) {
          const transportPath =
            deps.session.getPrimaryAuthority()?.transport.getTransportPath?.() ?? "unknown";
          const rawState = deps.streaming.getHealthSnapshot().stateKind;
          const streamingState = rawState === "INTERACTIVE" ? "LIVE" : rawState;
          void deps.telemetryReporter
            .recordSample({
              ts: new Date(sample.timestamp).toISOString(),
              transportPath,
              streamingState,
              fps: sample.fps,
              minFps: sample.minFps,
              rttMs: sample.rttMs,
              bitrateKbps: sample.bitrateKbps,
              droppedFrames: sample.droppedFrames,
              decoderErrors: sample.decoderErrors,
              signedDriftMs: sample.avDriftMs,
              playbackStallCount: 0,
            })
            .catch(() => undefined);
        }
      },
      getCurrentEpoch: () => deps.encoder.getCurrentEpoch(),
      reemitCachedAudioConfig: () => deps.encoder.reemitCachedAudioConfig(),
    });
  }

  // Spec: docs/specs/01-auth-security.md#2.2 / #2.4 / docs/specs/05-encoder-gpu.md#2.2
  async initialize(): Promise<void> {
    await this.deps.auth.assertNotLockedAtStartup();
    const legacyStatus = await this.resetHandlers.detectLegacyAtStartup();
    if (legacyStatus.legacyDataDetected) {
      return;
    }
    await this.deps.settings.load();
    await this.deps.deviceAuth?.load();
    try {
      await this.deps.encoder.detectBackend();
    } catch {
      // Spec 05 §2.2 / AC-12: 起動時プローブ失敗はサーバー起動を中断せず安全に継続する。
    }
    await this.deps.telemetry.initialize();
    if (this.deps.telemetryReporter && this.deps.telemetryReportingConfig) {
      const savedConfig = await this.deps.telemetryReportingConfig
        .loadConfig()
        .catch(() => ({ enabled: false, consentDecided: false }));
      this.deps.telemetryReporter.setEnabled(savedConfig.enabled);
      this.deps.telemetryReporter.setConsentDecided(savedConfig.consentDecided);
      await this.deps.telemetryReporter.loadPersistedIdentity();
    }
    this.startTelemetryHeartbeatTimer();
    this.deps.auth.startTokenSweep();
    this.stats.start();
  }

  private startTelemetryHeartbeatTimer(): void {
    if (!this.deps.telemetryReporter) {
      return;
    }
    if (this.telemetryHeartbeatTimer !== null) {
      this.deps.clock.clearInterval(this.telemetryHeartbeatTimer);
    }
    this.telemetryHeartbeatTimer = this.deps.clock.setInterval(() => {
      if (!this.deps.telemetryReporter?.isEffectiveEnabled()) {
        return;
      }
      this.deps.onCheckEncoderFallback?.();
      if (!this.deps.session.hasActivePrimaryOrActing()) {
        void this.deps.telemetryReporter.maybeSendHeartbeat().catch(() => undefined);
      }
    }, TELEMETRY_HEARTBEAT_CHECK_INTERVAL_MS);
  }

  // Spec: docs/specs/01-auth-security.md#2.1 / #2.4
  getSystemStatus(): SystemStatusResponse {
    const currentSettings = this.deps.settings.getCurrent();
    const lockout = this.deps.auth.getLockoutStatus();
    const legacy = this.resetHandlers.getLegacyStatus();
    return {
      isSetupCompleted: currentSettings.isSetupCompleted,
      hasActiveSession: this.deps.session.hasActivePrimaryOrActing(),
      powerState: this.deps.power.getStatus().state,
      consecutiveFailures: lockout.consecutiveFailures,
      isLocked: lockout.isLocked,
      remainingAttempts: lockout.remainingAttempts,
      locale: this.deps.env.locale,
      allowFileUrl: this.deps.env.allowFileUrl,
      legacyDataDetected: legacy.legacyDataDetected,
      legacyPinRequired: legacy.legacyPinRequired,
    };
  }

  // Spec: docs/specs/01-auth-security.md#2.3 / #2.4
  completeSetup(input: SetupRequestInput): Promise<PublicAppSettings> {
    if (this.resetHandlers.getLegacyStatus().legacyDataDetected) {
      throw new SettingsDomainError(
        "LEGACY_DATA_DETECTED",
        "Legacy V0.X data must be reset before initial setup",
        409,
      );
    }
    return this.settingsHandlers.completeSetup(input);
  }

  // Spec: docs/specs/01-auth-security.md#2.4 (AC-14)
  resetLegacyData(pin: string | undefined): Promise<ResetHandlerResult> {
    return this.resetHandlers.resetLegacyData(pin);
  }

  // Spec: docs/specs/01-auth-security.md#2.4 (AC-15)
  factoryReset(pin: string | undefined): Promise<ResetHandlerResult> {
    return this.resetHandlers.factoryReset(pin);
  }

  // Spec: docs/specs/01-auth-security.md#2.1
  updateSettings(patch: SettingsUpdateInput): Promise<PublicAppSettings> {
    return this.settingsHandlers.updateSettings(patch);
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  // 重複要求の単一化は `PowerService.enqueue()` の直列化が唯一所有する。
  requestBufferHold(): Promise<void> {
    return this.deps.power.enterBufferHold().then(() => undefined);
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  requestExitBufferHold(
    reason: "DRAINED" | "INTERACTION" | "LIVE_FALLBACK",
    atMs?: number,
  ): Promise<void> {
    return this.deps.power.exitBufferHold(reason, atMs).then(() => undefined);
  }

  // Spec: docs/specs/03-streaming-transport.md#2.2
  requestInteractiveEpochReset(atMs: number): Promise<void> {
    if (this.inFlightInteractiveReset !== null) {
      return this.inFlightInteractiveReset;
    }
    const run = (async () => {
      const newEpoch = await this.saga.resetDualEncoderPipeline();
      this.deps.streaming.completeInteractiveEpochReset(atMs, newEpoch);
      this.deps.encoder.reemitCachedAudioConfig();
    })().finally(() => {
      if (this.inFlightInteractiveReset === run) {
        this.inFlightInteractiveReset = null;
      }
    });
    this.inFlightInteractiveReset = run;
    return run;
  }

  // Spec: docs/specs/03-streaming-transport.md#2.5
  resetStream(): Promise<PowerActionResult> {
    return this.saga.resetStream();
  }

  // Spec: docs/specs/03-streaming-transport.md#2.1
  handleWsOpen(transport: SessionTransportPort): void {
    this.ws.handleOpen(transport);
  }

  // Spec: docs/specs/03-streaming-transport.md#2.1
  handleWsBinaryMessage(connectionId: SessionConnectionId, payload: Uint8Array): Promise<void> {
    return this.ws.handleBinaryMessage(connectionId, payload);
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.3
  handleWsClose(connectionId: SessionConnectionId, closeCode: number): void {
    this.ws.handleClose(connectionId, closeCode);
    if (!this.deps.session.hasActivePrimaryOrActing()) {
      void this.deps.telemetryReporter?.flushSessionEnd().catch(() => undefined);
    }
  }

  // Spec: docs/specs/08-observability.md#2.1
  recordEncodedPacket(packet: EncodedMediaPacket): void {
    this.stats.record(packet);
  }

  // Spec: docs/specs/08-observability.md#2.1
  getHealthStatus(): HealthResponse {
    const powerState = this.deps.power.getStatus().state;
    const uptimeSec = Math.max(
      0,
      Math.floor((this.deps.clock.monotonicMs() - this.startedAtMonotonicMs) / 1_000),
    );
    return {
      ok: powerState !== "ERROR",
      uptimeSec,
      timestamp: new Date(this.deps.clock.nowMs()).toISOString(),
      powerState,
      encoder: this.deps.encoder.getHealthStatus(),
      streaming: this.deps.streaming.getHealthSnapshot(),
    };
  }

  // Spec: docs/specs/01-auth-security.md#2.5 / docs/specs/02-session-multidisplay.md#2.4 (AC-15)
  async revokeApprovedDevice(deviceId: string): Promise<boolean> {
    if (this.deps.deviceAuth === undefined) {
      return false;
    }
    const result = await this.deps.deviceAuth.revokeDevice(deviceId);
    if (!result.revoked) {
      return false;
    }
    const revokedTokens = this.deps.auth.revokeTokensByDeviceId?.(deviceId) ?? [];
    this.ws.revokePendingByDeviceId(deviceId, "Device revoked");
    const disconnect = this.deps.session.revokeSessionsByDeviceId(
      deviceId,
      "Device revoked",
      revokedTokens,
    );
    for (const id of disconnect.revokedIds) {
      this.deps.streaming.handleSocketRemoved(id);
    }
    if (disconnect.primaryLost) {
      this.deps.power.onPrimaryDisconnected();
    }
    return true;
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.4
  async dispose(): Promise<void> {
    // 停止順序の不変条件: reset timer → resize timer → stats timer → auth sweep → power → streaming → transports。
    this.resetHandlers.cancelPendingRestart();
    this.resize.cancel();
    if (this.telemetryHeartbeatTimer !== null) {
      this.deps.clock.clearInterval(this.telemetryHeartbeatTimer);
      this.telemetryHeartbeatTimer = null;
    }
    this.stats.stop();
    this.deps.auth.stopTokenSweep();
    this.deps.power.dispose();
    this.deps.streaming.dispose();
    this.ws.clearPendingTransports();
  }
}
