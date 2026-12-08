import {
  type AlignedDimensions,
  type EncoderBackend,
  FRAME_SIZE,
  type StreamSettings,
  VIDEO_FLAG,
} from "@tesroid/shared";
import type { Clock, ManagedProcess, ProcessRunner, TimerHandle } from "../../infra/index.js";
import {
  type EncodePlan,
  type LifecycleGates,
  type PacketEmitter,
  terminateEncoderProcess,
  waitClockMs,
} from "./encoder-kernel.js";
import { buildEncoderProcessEnv, buildVideoFfmpegArgs } from "./ffmpeg-args.js";
import { ENCODER_WATCHDOG_CONSTANTS, getEncoderRetryDelayMs } from "./gpu-detector.js";
import { H264AvccParser } from "./h264-avcc-parser.js";
import type { GpuProbeResult } from "./ports.js";

export interface VideoProcessDeps {
  readonly clock: Clock;
  readonly processRunner: ProcessRunner;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly display: string;
  readonly pulseSocketPath: string;
}

export interface VideoBackendView {
  activeBackend(): EncoderBackend;
  vaapiDevice(): string | null;
  vaapiDriver(): string | null;
  retryAttempt(): number;
  noteFrameOutput(): void;
  hasCachedVaapiProbe(): boolean;
  shouldProbeVaapiAfterEarlyExit(): boolean;
  beginVaapiProbe(): Promise<GpuProbeResult>;
  noteVaapiProbeSuccess(probe: GpuProbeResult): void;
  applyEarlyExitFallback(vaapiAvailable: boolean): number;
  markLateCrashRetry(): void;
}

export interface VideoTimelineView {
  currentEpoch(): number;
  computeMasterPtsUs(): bigint;
}

export interface VideoContext {
  readonly gates: LifecycleGates;
  readonly backend: VideoBackendView;
  readonly timeline: VideoTimelineView;
  readonly facade: {
    requestVideoRestart(): Promise<void>;
    currentPlan(): EncodePlan;
    commitDimensions(capture: AlignedDimensions, encode: AlignedDimensions): void;
  };
  readonly emit: PacketEmitter;
}

// Spec: docs/specs/05-encoder-gpu.md#2.1
// 映像プロセス・ウォッチドッグ・再試行タイマーの唯一所有者。停止条件は自分のハンドル一致と facade ゲート参照のみ。
export class VideoEncoderProcess {
  private readonly deps: VideoProcessDeps;
  private readonly ctx: VideoContext;
  private readonly h264Parser = new H264AvccParser({
    headerReserveBytes: FRAME_SIZE.MEDIA_HEADER_BYTES,
  });

  private videoProc: ManagedProcess | null = null;
  private restartingVideo = false;
  private videoStartedAtMs = 0;
  private lastVideoFrameAtMs = 0;
  private videoReceivedFrame = false;

  private videoWatchdogTimer: TimerHandle | null = null;
  private videoRetryTimer: TimerHandle | null = null;

  constructor(deps: VideoProcessDeps, ctx: VideoContext) {
    this.deps = deps;
    this.ctx = ctx;
  }

  isRunning(): boolean {
    return this.videoProc !== null;
  }

  spawn(
    captureDimensions: AlignedDimensions,
    encodeDimensions: AlignedDimensions,
    settings: StreamSettings,
  ): void {
    this.clearVideoWatchdogTimer();
    this.h264Parser.reset();
    this.videoStartedAtMs = this.deps.clock.monotonicMs();
    this.lastVideoFrameAtMs = this.videoStartedAtMs;
    this.videoReceivedFrame = false;

    const args = buildVideoFfmpegArgs({
      backend: this.ctx.backend.activeBackend(),
      display: this.deps.display,
      captureDimensions,
      encodeDimensions,
      settings,
      vaapiDevice: this.ctx.backend.vaapiDevice(),
    });
    const env = buildEncoderProcessEnv(
      this.deps.baseEnv,
      this.ctx.backend.activeBackend() === "vaapi" ? this.ctx.backend.vaapiDriver() : null,
      this.deps.pulseSocketPath,
    );

    const proc = this.deps.processRunner.spawn({
      command: "ffmpeg",
      args,
      env,
    });
    this.videoProc = proc;
    this.armVideoWatchdog();

    proc.onStdout((chunk) => {
      if (
        this.videoProc !== proc ||
        this.ctx.gates.intentionallyStopped() ||
        this.ctx.gates.pausedForHold()
      ) {
        return;
      }
      const units = this.h264Parser.push(chunk);
      for (const unit of units) {
        if (unit.kind === "CONFIG") {
          this.ctx.emit({
            mediaType: "video",
            flags: VIDEO_FLAG.CONFIG,
            streamEpoch: this.ctx.timeline.currentEpoch(),
            ptsUs: 0n,
            payload: unit.data,
            ...(unit.frameBuffer !== undefined ? { frameBuffer: unit.frameBuffer } : {}),
          });
          continue;
        }
        this.videoReceivedFrame = true;
        this.lastVideoFrameAtMs = this.deps.clock.monotonicMs();
        this.ctx.backend.noteFrameOutput();
        const flags = VIDEO_FLAG.AVCC | (unit.isKeyframe ? VIDEO_FLAG.KEYFRAME : 0);
        this.ctx.emit({
          mediaType: "video",
          flags,
          streamEpoch: this.ctx.timeline.currentEpoch(),
          ptsUs: this.ctx.timeline.computeMasterPtsUs(),
          payload: unit.data,
          ...(unit.frameBuffer !== undefined ? { frameBuffer: unit.frameBuffer } : {}),
        });
      }
    });

    proc.onExit(() => {
      if (this.videoProc !== proc) {
        return;
      }
      this.videoProc = null;
      this.clearVideoWatchdogTimer();
      if (
        this.ctx.gates.intentionallyStopped() ||
        this.ctx.gates.pausedForHold() ||
        this.restartingVideo
      ) {
        return;
      }
      void this.handleUnexpectedVideoExit();
    });
  }

  async restartWithPlan(plan: EncodePlan): Promise<void> {
    this.clearVideoWatchdogTimer();
    this.clearRetryTimer();
    this.restartingVideo = true;
    try {
      const prevVideo = this.videoProc;
      this.videoProc = null;
      const hadPrev = prevVideo !== null;
      await terminateEncoderProcess(this.deps.processRunner, prevVideo);
      this.h264Parser.reset();

      if (hadPrev) {
        await waitClockMs(this.deps.clock, ENCODER_WATCHDOG_CONSTANTS.restartDelayMs);
      }
      if (this.ctx.gates.intentionallyStopped() || this.ctx.gates.pausedForHold()) {
        return;
      }

      this.spawn(plan.capture, plan.encode, plan.effectiveSettings);
      // Commit active dimensions atomically only after the new encoder process spawns.
      this.ctx.facade.commitDimensions(plan.capture, plan.encode);
    } finally {
      this.restartingVideo = false;
    }
  }

  detach(): ManagedProcess | null {
    const video = this.videoProc;
    this.videoProc = null;
    return video;
  }

  resetParser(): void {
    this.h264Parser.reset();
  }

  clearRetryTimer(): void {
    if (this.videoRetryTimer !== null) {
      this.deps.clock.clearTimeout(this.videoRetryTimer);
      this.videoRetryTimer = null;
    }
  }

  clearTimers(): void {
    this.clearVideoWatchdogTimer();
    this.clearRetryTimer();
  }

  private async handleUnexpectedVideoExit(): Promise<void> {
    const livedMs = Math.max(0, this.deps.clock.monotonicMs() - this.videoStartedAtMs);
    let delayAttempt = this.ctx.backend.retryAttempt();

    if (!this.videoReceivedFrame && livedMs < ENCODER_WATCHDOG_CONSTANTS.earlyCrashWindowMs) {
      let vaapiAvailable = this.ctx.backend.hasCachedVaapiProbe();
      if (this.ctx.backend.shouldProbeVaapiAfterEarlyExit()) {
        const vaapiProbe = await this.ctx.backend.beginVaapiProbe();
        if (vaapiProbe.reason !== "fixed_vaapi_probe_failed") {
          this.ctx.backend.noteVaapiProbeSuccess(vaapiProbe);
          vaapiAvailable = true;
        }
      }

      if (this.ctx.gates.intentionallyStopped() || this.ctx.gates.pausedForHold()) {
        return;
      }

      delayAttempt = this.ctx.backend.applyEarlyExitFallback(vaapiAvailable);
    } else {
      this.ctx.backend.markLateCrashRetry();
    }

    const delayMs = getEncoderRetryDelayMs(delayAttempt);
    this.clearRetryTimer();
    this.videoRetryTimer = this.deps.clock.setTimeout(() => {
      this.videoRetryTimer = null;
      if (
        this.ctx.gates.intentionallyStopped() ||
        this.ctx.gates.pausedForHold() ||
        this.videoProc !== null
      ) {
        return;
      }
      const plan = this.ctx.facade.currentPlan();
      this.spawn(plan.capture, plan.encode, plan.effectiveSettings);
      this.ctx.facade.commitDimensions(plan.capture, plan.encode);
    }, delayMs);
  }

  private armVideoWatchdog(delayMs: number = ENCODER_WATCHDOG_CONSTANTS.videoStallTimeoutMs): void {
    this.clearVideoWatchdogTimer();
    if (
      this.ctx.gates.intentionallyStopped() ||
      this.ctx.gates.pausedForHold() ||
      this.videoProc === null
    ) {
      return;
    }
    this.videoWatchdogTimer = this.deps.clock.setTimeout(() => {
      this.videoWatchdogTimer = null;
      if (
        this.ctx.gates.intentionallyStopped() ||
        this.ctx.gates.pausedForHold() ||
        this.videoProc === null
      ) {
        return;
      }
      const elapsedMs = this.deps.clock.monotonicMs() - this.lastVideoFrameAtMs;
      if (elapsedMs < ENCODER_WATCHDOG_CONSTANTS.videoStallTimeoutMs) {
        this.armVideoWatchdog(
          Math.max(1, ENCODER_WATCHDOG_CONSTANTS.videoStallTimeoutMs - elapsedMs),
        );
        return;
      }
      void this.ctx.facade.requestVideoRestart();
    }, delayMs);
  }

  private clearVideoWatchdogTimer(): void {
    if (this.videoWatchdogTimer !== null) {
      this.deps.clock.clearTimeout(this.videoWatchdogTimer);
      this.videoWatchdogTimer = null;
    }
  }
}
