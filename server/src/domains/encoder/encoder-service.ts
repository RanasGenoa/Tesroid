import type {
  AlignedDimensions,
  EncoderBackend,
  EncoderHealthStatus,
  EncoderMode,
  StreamSettings,
} from "@tesroid/shared";
import type { Clock, ProcessRunner } from "../../infra/index.js";
import type { SettingsRepository } from "../settings/ports.js";
import { AudioEncoderProcess } from "./audio-encoder-process.js";
import { EncoderBackendState } from "./encoder-backend-state.js";
import { type EncodePlan, type LifecycleGates, terminateEncoderProcess } from "./encoder-kernel.js";
import { computeEncodePlan } from "./encoder-plan.js";
import { EncoderTimeline } from "./encoder-timeline.js";
import type {
  EncoderControlPort,
  EncoderPacketListener,
  GpuHardwareProbePort,
  GpuProbeResult,
} from "./ports.js";
import { VideoEncoderProcess } from "./video-encoder-process.js";

const DEFAULT_LAYOUT_DIMENSIONS: AlignedDimensions = { width: 1280, height: 720 };

export interface EncoderServiceDeps {
  readonly clock: Clock;
  readonly settings: SettingsRepository;
  readonly processRunner: ProcessRunner;
  readonly gpuProbe: GpuHardwareProbePort;
  readonly mode: EncoderMode;
  readonly display: string;
  readonly pulseSocketPath: string;
  readonly explicitVaapiDevice: string | null;
  readonly explicitVaapiDriver: string | null;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}

export class EncoderService implements EncoderControlPort {
  private readonly deps: EncoderServiceDeps;
  private readonly baseEnv: Readonly<Record<string, string | undefined>>;
  private readonly listeners = new Set<EncoderPacketListener>();

  private readonly timeline: EncoderTimeline;
  private readonly backend: EncoderBackendState;
  private readonly video: VideoEncoderProcess;
  private readonly audio: AudioEncoderProcess;

  private intentionallyStopped = true;
  private pausedForHold = false;

  private baseLayoutDimensions: AlignedDimensions = { ...DEFAULT_LAYOUT_DIMENSIONS };
  private activeCaptureDimensions: AlignedDimensions;
  private activeEncodeDimensions: AlignedDimensions;

  // Spec: docs/specs/05-encoder-gpu.md#2.1
  constructor(deps: EncoderServiceDeps) {
    this.deps = deps;
    this.baseEnv = deps.baseEnv ?? process.env;

    const gates: LifecycleGates = {
      intentionallyStopped: () => this.intentionallyStopped,
      pausedForHold: () => this.pausedForHold,
    };
    this.timeline = new EncoderTimeline(deps.clock);
    this.backend = new EncoderBackendState({
      clock: deps.clock,
      settings: deps.settings,
      gpuProbe: deps.gpuProbe,
      mode: deps.mode,
      explicitVaapiDevice: deps.explicitVaapiDevice,
      explicitVaapiDriver: deps.explicitVaapiDriver,
    });
    this.video = new VideoEncoderProcess(
      {
        clock: deps.clock,
        processRunner: deps.processRunner,
        baseEnv: this.baseEnv,
        display: deps.display,
        pulseSocketPath: deps.pulseSocketPath,
      },
      {
        gates,
        backend: {
          activeBackend: () => this.backend.getActiveBackend(),
          vaapiDevice: () => this.backend.getRenderNode(),
          vaapiDriver: () => this.backend.getVaapiDriverRaw(),
          retryAttempt: () => this.backend.retryAttempt(),
          noteFrameOutput: () => this.backend.noteFrameOutput(),
          hasCachedVaapiProbe: () => this.backend.hasCachedVaapiProbe(),
          shouldProbeVaapiAfterEarlyExit: () => this.backend.shouldProbeVaapiAfterEarlyExit(),
          beginVaapiProbe: () => this.backend.beginVaapiProbe(),
          noteVaapiProbeSuccess: (probe) => this.backend.noteVaapiProbeSuccess(probe),
          applyEarlyExitFallback: (vaapiAvailable) =>
            this.backend.applyEarlyExitFallback(vaapiAvailable),
          markLateCrashRetry: () => this.backend.markLateCrashRetry(),
        },
        timeline: this.timeline,
        facade: {
          requestVideoRestart: () => this.restartVideoOnly(),
          currentPlan: () => this.currentPlan(),
          commitDimensions: (capture, encode) => this.commitDimensions(capture, encode),
        },
        emit: (packet) => this.emitPacket(packet),
      },
    );
    this.audio = new AudioEncoderProcess(
      {
        clock: deps.clock,
        settings: deps.settings,
        processRunner: deps.processRunner,
        baseEnv: this.baseEnv,
        pulseSocketPath: deps.pulseSocketPath,
      },
      {
        gates,
        timeline: this.timeline,
        emit: (packet) => this.emitPacket(packet),
      },
    );

    const initialStream = deps.settings.getCurrent().stream;
    const resolved = this.computePlan(initialStream);
    this.activeCaptureDimensions = resolved.capture;
    this.activeEncodeDimensions = resolved.encode;
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.2
  async detectBackend(): Promise<GpuProbeResult> {
    return this.backend.detect();
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.2
  getActiveBackend(): EncoderBackend {
    return this.backend.getActiveBackend();
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.2
  getRenderNode(): string | null {
    return this.backend.getRenderNode();
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.1
  getVaapiDriver(): string | null {
    return this.backend.getActiveBackend() === "vaapi" ? this.backend.getVaapiDriverRaw() : null;
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.2
  // Spec: docs/specs/08-observability.md#2.1
  getHealthStatus(): EncoderHealthStatus {
    const stream = this.deps.settings.getCurrent().stream;
    return {
      running: this.video.isRunning() && this.audio.isRunning(),
      backend: this.backend.getActiveBackend(),
      mode: this.deps.mode,
      compressionLevel:
        this.backend.getActiveBackend() === "vaapi" ? stream.vaapi.compressionLevel : null,
      x264Preset: this.backend.getActiveBackend() === "software" ? stream.x264Preset : null,
      vaapiDriver:
        this.backend.getActiveBackend() === "vaapi" ? this.backend.getVaapiDriverRaw() : null,
      lastFallbackReason: this.backend.getLastFallbackReason(),
      lastFallbackAt: this.backend.getLastFallbackAt(),
      captureResolution: { ...this.activeCaptureDimensions },
      encodeResolution: { ...this.activeEncodeDimensions },
    };
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.3
  async ensureDualRunning(): Promise<void> {
    if (!this.backend.isDetected()) {
      await this.detectBackend();
    }

    this.intentionallyStopped = false;
    this.pausedForHold = false;
    this.video.clearRetryTimer();
    this.audio.clearRetryTimer();

    this.timeline.resumeForActive();

    const stream = this.deps.settings.getCurrent().stream;
    const plan = this.computePlan(stream);
    this.activeCaptureDimensions = plan.capture;
    this.activeEncodeDimensions = plan.encode;

    if (!this.video.isRunning()) {
      this.video.spawn(plan.capture, plan.encode, plan.effectiveSettings);
    }
    if (!this.audio.isRunning()) {
      this.audio.spawn(stream.audioBitrate);
    }
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.3
  async stopAll(): Promise<void> {
    this.intentionallyStopped = true;
    this.pausedForHold = false;
    this.video.clearTimers();
    this.audio.clearRetryTimer();

    const video = this.video.detach();
    const audio = this.audio.detach();

    await Promise.all([
      terminateEncoderProcess(this.deps.processRunner, video),
      terminateEncoderProcess(this.deps.processRunner, audio),
    ]);
    this.video.resetParser();
    this.audio.resetParser();
  }

  // Spec: docs/specs/03-streaming-transport.md#2.1
  advanceEpochAndResetClock(): number {
    const epoch = this.timeline.advanceEpochAndResetClock();
    this.audio.resetPtsState();
    return epoch;
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.3
  async pauseWithTimelineComp(): Promise<void> {
    this.timeline.noteHoldPaused();
    this.pausedForHold = true;
    this.video.clearTimers();
    this.audio.clearRetryTimer();

    const video = this.video.detach();
    const audio = this.audio.detach();

    await Promise.all([
      terminateEncoderProcess(this.deps.processRunner, video),
      terminateEncoderProcess(this.deps.processRunner, audio),
    ]);
    this.video.resetParser();
    this.audio.resetParser();
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.3
  clearTimelineComp(): void {
    this.timeline.clearTimelineComp();
  }

  // Spec: docs/specs/03-streaming-transport.md#2.1
  getCurrentEpoch(): number {
    return this.timeline.currentEpoch();
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.4 / AC-13
  async reconfigureDimensions(layoutDimensions: AlignedDimensions): Promise<void> {
    this.baseLayoutDimensions = { ...layoutDimensions };
    const stream = this.deps.settings.getCurrent().stream;
    this.backend.syncVaapiFlagsFromStream(stream);
    const plan = this.computePlan(stream);

    if (!this.video.isRunning() || this.intentionallyStopped || this.pausedForHold) {
      this.commitDimensions(plan.capture, plan.encode);
      return;
    }

    await this.video.restartWithPlan(plan);
    if (!this.intentionallyStopped && !this.pausedForHold) {
      this.audio.reemitCachedConfig();
    }
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.1 / AC-13
  async applySettingsUpdate(options: {
    readonly videoChanged: boolean;
    readonly audioChanged: boolean;
    readonly dimensionsChanged: boolean;
  }): Promise<void> {
    const stream = this.deps.settings.getCurrent().stream;

    if (options.videoChanged || options.dimensionsChanged) {
      this.backend.syncVaapiFlagsFromStream(stream);
      const plan = this.computePlan(stream);
      if (this.video.isRunning() && !this.intentionallyStopped && !this.pausedForHold) {
        await this.video.restartWithPlan(plan);
      } else {
        this.activeCaptureDimensions = plan.capture;
        this.activeEncodeDimensions = plan.encode;
      }
    }

    if (
      options.audioChanged &&
      this.audio.isRunning() &&
      !this.intentionallyStopped &&
      !this.pausedForHold
    ) {
      await this.audio.restartOnly();
    }
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.1
  async restartVideoOnly(): Promise<void> {
    if (this.intentionallyStopped || this.pausedForHold) {
      return;
    }
    if (!this.backend.isDetected()) {
      await this.detectBackend();
    }
    const plan = this.currentPlan();
    await this.video.restartWithPlan(plan);
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.1
  async restartAudioOnly(): Promise<void> {
    if (this.intentionallyStopped || this.pausedForHold) {
      return;
    }
    await this.audio.restartOnly();
  }

  reemitCachedAudioConfig(): void {
    this.audio.reemitCachedConfig();
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.1
  subscribePackets(listener: EncoderPacketListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private currentPlan(): EncodePlan {
    return this.computePlan(this.deps.settings.getCurrent().stream);
  }

  private computePlan(stream: StreamSettings): EncodePlan {
    return computeEncodePlan(this.baseLayoutDimensions, stream, this.backend.vaapiOverrides());
  }

  private commitDimensions(capture: AlignedDimensions, encode: AlignedDimensions): void {
    this.activeCaptureDimensions = capture;
    this.activeEncodeDimensions = encode;
  }

  private emitPacket(packet: {
    readonly mediaType: "video" | "audio";
    readonly flags: number;
    readonly streamEpoch: number;
    readonly ptsUs: bigint;
    readonly payload: Uint8Array;
  }): void {
    for (const listener of this.listeners) {
      listener(packet);
    }
  }
}
