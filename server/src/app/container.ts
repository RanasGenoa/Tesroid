import { existsSync } from "node:fs";
import path from "node:path";
import {
  type AlignedDimensions,
  encodeServerControlFrame,
  normalizeOsArch,
  normalizeOsPlatform,
  type TelemetryReportEnvInfo,
} from "@tesroid/shared";
import {
  AuthRateLimiter,
  AuthService,
  BcryptPasswordHasher,
  CryptoTokenGenerator,
  DeviceAuthStore,
  LockoutManager,
  SessionTokenStore,
} from "../domains/auth/index.js";
import type {
  AuthRateLimiterPort,
  AuthServicePort,
  DeviceAuthPort,
  LockoutShutdownHandler,
  PasswordHasher,
  TokenGenerator,
} from "../domains/auth/ports.js";
import { BrowserInputRouter, BrowserService } from "../domains/browser/index.js";
import type { BrowserControlPort, CdpClientPort } from "../domains/browser/ports.js";
import { EncoderService, NodeGpuHardwareProbe } from "../domains/encoder/index.js";
import type { EncoderControlPort, GpuHardwareProbePort } from "../domains/encoder/ports.js";
import {
  MetricsRingBuffer,
  type TelemetryHttpClientPort,
  type TelemetryIdentityStorePort,
  TelemetryReporter,
  TelemetryStore,
} from "../domains/observability/index.js";
import type { MetricsServicePort, TelemetryServicePort } from "../domains/observability/ports.js";
import { PowerService, PowerTimers } from "../domains/power/index.js";
import type { PowerControllerPort } from "../domains/power/ports.js";
import { SessionRegistry, SessionService } from "../domains/session/index.js";
import type { SessionServicePort } from "../domains/session/ports.js";
import type { SettingsRepository } from "../domains/settings/ports.js";
import { SettingsService } from "../domains/settings/settings-service.js";
import { CatchupPacer, MediaRingBuffer, StreamingController } from "../domains/streaming/index.js";
import type { StreamingControlPort } from "../domains/streaming/ports.js";
import {
  type AtomicJsonStore,
  type Clock,
  type DataDirectoryPort,
  FileTeeStructuredLogger,
  generateEd25519Identity,
  type JsonlStore,
  NodeAtomicJsonStore,
  NodeCdpClient,
  NodeDataDirectoryStore,
  NodeJsonlStore,
  NodeProcessExit,
  NodeProcessRunner,
  NodeProcessTreeController,
  NodeStructuredLogger,
  NodeTelemetryHttpClient,
  NodeTelemetryIdentityStore,
  NodeTelemetryReportingConfigStore,
  NoopTelemetryHttpClient,
  type ProcessExitPort,
  type ProcessRunner,
  type ProcessTreeController,
  resolveServerAppVersion,
  type ServerEnvConfig,
  type StructuredLogger,
  SystemClock,
  signTelemetryRequest,
  solvePowChallenge,
  type TelemetryReportingConfigStorePort,
} from "../infra/index.js";
import { ServerCoordinator } from "./coordinator.js";
import {
  createEncoderFallbackTracker,
  createTelemetryObservingLogger,
  isTelemetryRelayEnabled,
  isTelemetryTurnConfigured,
  mapTelemetryEncoderBackend,
} from "./telemetry-wiring.js";

const DEFAULT_BROWSER_VIEWPORT: AlignedDimensions = { width: 1280, height: 720 };
const DEFAULT_CDP_PORT = 9222;

// 仕様 06 §2.1: PulseAudio ネイティブソケットは /tmp/pulse-socket に固定。
// イメージへ焼き込む /etc/pulse/tesroid.pa の socket= と必ず一致させること（pulse-socket-consistency テストで機械保証）。
export const PULSE_SOCKET_PATH = "/tmp/pulse-socket";

export interface AppContainerOverrides {
  readonly clock?: Clock;
  readonly dataDir?: DataDirectoryPort;
  readonly jsonStore?: AtomicJsonStore;
  readonly jsonlStore?: JsonlStore;
  readonly processRunner?: ProcessRunner;
  readonly processTree?: ProcessTreeController;
  readonly processExit?: ProcessExitPort;
  readonly cdp?: CdpClientPort;
  readonly gpuProbe?: GpuHardwareProbePort;
  readonly passwordHasher?: PasswordHasher;
  readonly tokenGenerator?: TokenGenerator;
  readonly browser?: BrowserControlPort;
  readonly encoder?: EncoderControlPort;
  readonly session?: SessionServicePort;
  readonly streaming?: StreamingControlPort;
  readonly power?: PowerControllerPort;
  readonly metrics?: MetricsServicePort;
  readonly telemetry?: TelemetryServicePort;
  readonly telemetryReporter?: TelemetryReporter;
  readonly telemetryReportingConfig?: TelemetryReportingConfigStorePort;
  readonly telemetryHttpClient?: TelemetryHttpClientPort;
  readonly telemetryIdentityStore?: TelemetryIdentityStorePort;
  readonly logger?: StructuredLogger;
  readonly lockoutShutdownHandler?: LockoutShutdownHandler;
  readonly authRateLimiter?: AuthRateLimiterPort;
  readonly deviceAuth?: DeviceAuthPort;
}

export interface AppContainer {
  readonly env: ServerEnvConfig;
  readonly clock: Clock;
  readonly logger: StructuredLogger;
  readonly settings: SettingsRepository;
  readonly auth: AuthServicePort;
  readonly authRateLimiter: AuthRateLimiterPort;
  readonly deviceAuth: DeviceAuthPort;
  readonly session: SessionServicePort;
  readonly browser: BrowserControlPort;
  readonly encoder: EncoderControlPort;
  readonly streaming: StreamingControlPort;
  readonly power: PowerControllerPort;
  readonly metrics: MetricsServicePort;
  readonly telemetry: TelemetryServicePort;
  readonly telemetryReporter: TelemetryReporter;
  readonly telemetryReportingConfig: TelemetryReportingConfigStorePort;
  readonly coordinator: ServerCoordinator;
  dispose(): Promise<void>;
}

// Spec: docs/architecture.md#1.2
export function createAppContainer(
  env: ServerEnvConfig,
  overrides?: AppContainerOverrides,
): AppContainer {
  const clock = overrides?.clock ?? new SystemClock();
  let telemetryReporterRef: TelemetryReporter | undefined;
  const baseLogger: StructuredLogger =
    overrides?.logger ??
    (env.structuredLogDir
      ? new FileTeeStructuredLogger({
          inner: new NodeStructuredLogger(),
          dir: env.structuredLogDir,
          clock,
        })
      : new NodeStructuredLogger());
  const logger: StructuredLogger = createTelemetryObservingLogger(
    baseLogger,
    () => telemetryReporterRef,
  );
  const dataDir = overrides?.dataDir ?? new NodeDataDirectoryStore(env.dataDir);
  const jsonStore = overrides?.jsonStore ?? new NodeAtomicJsonStore();
  const jsonlStore = overrides?.jsonlStore ?? new NodeJsonlStore();
  const processRunner = overrides?.processRunner ?? new NodeProcessRunner();
  const processTree = overrides?.processTree ?? new NodeProcessTreeController({ processRunner });
  const processExit = overrides?.processExit ?? new NodeProcessExit();
  const gpuProbe = overrides?.gpuProbe ?? new NodeGpuHardwareProbe({ processRunner });
  const passwordHasher = overrides?.passwordHasher ?? new BcryptPasswordHasher();
  const tokenGenerator = overrides?.tokenGenerator ?? new CryptoTokenGenerator();

  const settings = new SettingsService({
    store: jsonStore,
    filePath: path.join(env.dataDir, "settings.json"),
    allowFileUrl: env.allowFileUrl,
  });
  const tokenStore = new SessionTokenStore({ clock, tokenGenerator });
  const lockout = new LockoutManager({
    clock,
    store: jsonStore,
    filePath: path.join(env.dataDir, "lockout.json"),
    processExit,
    logger,
  });

  let sessionRef: SessionServicePort | undefined;
  const pulseSocketPath = PULSE_SOCKET_PATH;
  const cdp = overrides?.cdp ?? new NodeCdpClient({ clock });
  const onDroppedInput = (_kind: string, reason: string): void => {
    if (reason === "cdp_disconnected") {
      void telemetryReporterRef?.recordError("cdp_disconnect", "CDP_DISCONNECTED").catch(() => {});
    }
  };
  const browser =
    overrides?.browser ??
    new BrowserService({
      clock,
      settings,
      processRunner,
      processTree,
      cdp,
      inputRouter: new BrowserInputRouter({ clock, cdp, onDroppedInput }),
      onDroppedInput,
      config: {
        display: env.display,
        locale: env.locale,
        userDataDir: path.join(env.dataDir, "chrome-profile"),
        pulseSocketPath,
        cdpPort: DEFAULT_CDP_PORT,
        viewport: DEFAULT_BROWSER_VIEWPORT,
        allowFileUrl: env.allowFileUrl,
      },
      onPageInfoChanged: (info) => {
        if (info.url === null) {
          return;
        }
        const frame = encodeServerControlFrame({
          type: "PAGE_INFO",
          url: info.url,
          title: info.title ?? "",
        });
        for (const client of sessionRef?.getAllSessions() ?? []) {
          client.transport.sendBinary(frame);
        }
      },
    });

  const encoder =
    overrides?.encoder ??
    new EncoderService({
      clock,
      settings,
      processRunner,
      gpuProbe,
      mode: env.encoderMode,
      display: env.display,
      pulseSocketPath,
      explicitVaapiDevice: env.vaapiDevice,
      explicitVaapiDriver: env.libvaDriverName,
    });

  const metrics = overrides?.metrics ?? new MetricsRingBuffer();
  const telemetry =
    overrides?.telemetry ??
    new TelemetryStore({
      clock,
      settings,
      jsonlStore,
      logDir: env.telemetryLogDir,
    });

  const shutdownHandler: LockoutShutdownHandler = overrides?.lockoutShutdownHandler ?? {
    onLockoutTriggered: async () => {
      sessionRef?.closeAllWithPolicyViolation("Security lockout triggered");
    },
  };

  const deviceAuth: DeviceAuthPort =
    overrides?.deviceAuth ??
    new DeviceAuthStore({
      clock,
      store: jsonStore,
      filePath: path.join(env.dataDir, "device-auth.json"),
      logger,
    });
  const auth = new AuthService({
    clock,
    settings,
    passwordHasher,
    tokenStore,
    lockout,
    deviceAuth,
    shutdownHandler,
  });
  const authRateLimiter = overrides?.authRateLimiter ?? new AuthRateLimiter({ clock });

  let powerRef: PowerControllerPort | undefined;
  let sessionServiceRef: SessionService | undefined;

  const session: SessionServicePort =
    overrides?.session ??
    (() => {
      const registry = new SessionRegistry({
        clock,
        onGraceExpired: () => {
          sessionServiceRef?.handleReloadGraceExpired();
        },
      });
      const service = new SessionService({
        clock,
        auth,
        deviceAuth,
        settings,
        registry,
        callbacks: {
          getStreamEpoch: () => encoder.getCurrentEpoch(),
          onReloadGraceExpiredWithoutSecondary: () => {
            powerRef?.onPrimaryDisconnected();
          },
        },
      });
      sessionServiceRef = service;
      return service;
    })();
  sessionRef = session;

  let coordinatorRef: ServerCoordinator | undefined;
  const streaming: StreamingControlPort =
    overrides?.streaming ??
    new StreamingController({
      clock,
      settings,
      session,
      ringBuffer: new MediaRingBuffer({
        maxSeconds: env.playbackBufferSeconds,
        maxBytes: env.playbackBufferMaxBytes,
      }),
      catchupPacer: new CatchupPacer({ clock }),
      logger,
      lifecycle: {
        requestBufferHold: async () => {
          await coordinatorRef?.requestBufferHold();
        },
        requestExitBufferHold: async (reason, atMs) => {
          await coordinatorRef?.requestExitBufferHold(reason, atMs);
        },
        requestInteractiveEpochReset: async (atMs) => {
          await coordinatorRef?.requestInteractiveEpochReset(atMs);
        },
      },
    });

  let powerServiceRef: PowerService | undefined;
  const power: PowerControllerPort =
    overrides?.power ??
    (() => {
      const timers = new PowerTimers({
        clock,
        onAutoSleepExpired: () => {
          void powerServiceRef?.handleAutoSleepExpired().catch(() => undefined);
        },
        onHoldExpired: () => {
          void powerServiceRef?.handleHoldExpired().catch(() => undefined);
        },
      });
      const service = new PowerService({
        clock,
        settings,
        browser,
        encoder,
        streaming,
        session,
        timers,
        holdExpireMinutes: env.bufferHoldExpireMinutes,
        logger,
      });
      powerServiceRef = service;
      return service;
    })();
  powerRef = power;

  const telemetryReportingConfig: TelemetryReportingConfigStorePort =
    overrides?.telemetryReportingConfig ??
    new NodeTelemetryReportingConfigStore({
      store: jsonStore,
      filePath: path.join(env.dataDir, "telemetry-reporting.json"),
    });
  const telemetryIdentityStore: TelemetryIdentityStorePort =
    overrides?.telemetryIdentityStore ??
    new NodeTelemetryIdentityStore({
      store: jsonStore,
      filePath: path.join(env.dataDir, "telemetry-identity.json"),
    });
  const telemetryEndpointUrl = env.telemetryEndpointUrl ?? null;
  const telemetryHttpClient: TelemetryHttpClientPort =
    overrides?.telemetryHttpClient ??
    (telemetryEndpointUrl !== null
      ? new NodeTelemetryHttpClient({ endpointUrl: telemetryEndpointUrl })
      : new NoopTelemetryHttpClient());
  const encoderFallbackTracker = createEncoderFallbackTracker(encoder);
  const inDocker = existsSync("/.dockerenv");
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "22", 10) || 22;
  const telemetryReporter =
    overrides?.telemetryReporter ??
    new TelemetryReporter({
      envPolicy: {
        forcedOff: env.telemetryReportingForcedOff ?? true,
        forcedOffReason:
          env.telemetryReportingForcedOffReason !== undefined
            ? env.telemetryReportingForcedOffReason
            : env.telemetryReportingForcedOff === false
              ? null
              : "no_endpoint",
        endpointUrl: telemetryEndpointUrl,
      },
      identityStore: telemetryIdentityStore,
      httpClient: telemetryHttpClient,
      crypto: {
        generateIdentity: generateEd25519Identity,
        sign: signTelemetryRequest,
        solvePow: solvePowChallenge,
      },
      getEnvInfo: (): TelemetryReportEnvInfo => {
        const enc = encoder.getHealthStatus();
        return {
          appVersion: resolveServerAppVersion() ?? "0.0.0",
          nodeMajor,
          osPlatform: normalizeOsPlatform(process.platform),
          osArch: normalizeOsArch(process.arch),
          inDocker,
          transportMode: env.transportMode ?? "ws",
          relayEnabled: isTelemetryRelayEnabled(env),
          turnConfigured: isTelemetryTurnConfigured(env),
          deviceGateEnabled: deviceAuth.isGateEnabled(),
          encoderBackend: mapTelemetryEncoderBackend(enc.backend),
          encoderFallbackCount: encoderFallbackTracker.getCount(),
        };
      },
      now: () => clock.nowMs(),
    });
  telemetryReporterRef = telemetryReporter;

  const coordinator = new ServerCoordinator({
    clock,
    env,
    dataDir,
    processExit,
    settings,
    auth,
    deviceAuth,
    session,
    browser,
    encoder,
    streaming,
    power,
    metrics,
    telemetry,
    telemetryReporter,
    telemetryReportingConfig,
    onCheckEncoderFallback: () => encoderFallbackTracker.checkAndReport(telemetryReporterRef),
    logger,
  });
  coordinatorRef = coordinator;

  const unsubscribePackets = encoder.subscribePackets((packet) => {
    streaming.ingestEncodedPacket(packet);
    coordinator.recordEncodedPacket(packet);
  });

  return {
    env,
    clock,
    logger,
    settings,
    auth,
    authRateLimiter,
    deviceAuth,
    session,
    browser,
    encoder,
    streaming,
    power,
    metrics,
    telemetry,
    telemetryReporter,
    telemetryReportingConfig,
    coordinator,
    dispose: async () => {
      unsubscribePackets();
      await coordinator.dispose();
      session.dispose();
      await Promise.allSettled([
        Promise.resolve().then(() => encoder.stopAll()),
        Promise.resolve().then(() => browser.stop()),
      ]);
      await logger.close?.();
    },
  };
}
