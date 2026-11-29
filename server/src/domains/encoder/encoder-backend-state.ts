import type { EncoderBackend, EncoderMode, StreamSettings } from "@tesroid/shared";
import type { Clock } from "../../infra/index.js";
import type { SettingsRepository } from "../settings/ports.js";
import {
  computeNextFallbackStep,
  detectBestEncoderBackend,
  type FallbackLadderState,
} from "./gpu-detector.js";
import type { GpuHardwareProbePort, GpuProbeResult } from "./ports.js";

export interface EncoderBackendStateDeps {
  readonly clock: Clock;
  readonly settings: SettingsRepository;
  readonly gpuProbe: GpuHardwareProbePort;
  readonly mode: EncoderMode;
  readonly explicitVaapiDevice: string | null;
  readonly explicitVaapiDriver: string | null;
}

function initialBackendForMode(mode: EncoderMode): EncoderBackend {
  if (mode === "nvenc") {
    return "nvenc";
  }
  if (mode === "vaapi") {
    return "vaapi";
  }
  return "software";
}

// Spec: docs/specs/05-encoder-gpu.md#2.2
// バックエンド検出・フォールバック梯子状態の唯一所有者（Phase 6B 裁定 3）。梯子の進行は fallbackState 単一のみが保持する。
export class EncoderBackendState {
  private readonly deps: EncoderBackendStateDeps;
  private backendDetected = false;
  private activeBackend: EncoderBackend;
  private vaapiDevice: string | null;
  private vaapiDriver: string | null;
  private vaapiFallbackCache: GpuProbeResult | null = null;
  private fallbackState: FallbackLadderState;
  private lastFallbackReason: string | null = null;
  private lastFallbackAt: string | null = null;

  constructor(deps: EncoderBackendStateDeps) {
    this.deps = deps;
    this.activeBackend = initialBackendForMode(deps.mode);
    this.vaapiDevice = deps.explicitVaapiDevice;
    this.vaapiDriver = deps.explicitVaapiDriver;

    const initialStream = deps.settings.getCurrent().stream;
    this.fallbackState = {
      mode: deps.mode,
      backend: this.activeBackend,
      vaapiLowPower: initialStream.vaapi.lowPower,
      gpuColorConvert: initialStream.vaapi.gpuColorConvert,
      retryAttempt: 0,
    };
  }

  async detect(): Promise<GpuProbeResult> {
    const result = await detectBestEncoderBackend(
      this.deps.mode,
      this.deps.gpuProbe,
      this.deps.explicitVaapiDevice,
      this.deps.explicitVaapiDriver,
    );

    this.backendDetected = true;
    this.activeBackend = result.backend;
    this.vaapiDevice = result.vaapiDevice;
    this.vaapiDriver = result.vaapiDriver;
    // 仕様 06 §2.1 のページ側コーデック方針は VAAPI プロフィール出力から機械的に判定する（推測で既定値を置かない）。
    if (result.backend === "vaapi") {
      this.vaapiFallbackCache = result;
    }

    const stream = this.deps.settings.getCurrent().stream;
    this.fallbackState = {
      mode: this.deps.mode,
      backend: result.backend,
      vaapiLowPower: stream.vaapi.lowPower,
      gpuColorConvert: stream.vaapi.gpuColorConvert,
      retryAttempt: 0,
    };

    return result;
  }

  isDetected(): boolean {
    return this.backendDetected;
  }

  getActiveBackend(): EncoderBackend {
    return this.activeBackend;
  }

  getRenderNode(): string | null {
    return this.vaapiDevice;
  }

  getVaapiDriverRaw(): string | null {
    return this.vaapiDriver;
  }

  getLastFallbackReason(): string | null {
    return this.lastFallbackReason;
  }

  getLastFallbackAt(): string | null {
    return this.lastFallbackAt;
  }

  vaapiOverrides(): { readonly lowPower: boolean; readonly gpuColorConvert: boolean } {
    return {
      lowPower: this.fallbackState.vaapiLowPower,
      gpuColorConvert: this.fallbackState.gpuColorConvert,
    };
  }

  syncVaapiFlagsFromStream(stream: StreamSettings): void {
    this.fallbackState = {
      ...this.fallbackState,
      vaapiLowPower: stream.vaapi.lowPower,
      gpuColorConvert: stream.vaapi.gpuColorConvert,
    };
  }

  noteFrameOutput(): void {
    if (this.fallbackState.retryAttempt !== 0) {
      this.fallbackState = { ...this.fallbackState, retryAttempt: 0 };
    }
  }

  retryAttempt(): number {
    return this.fallbackState.retryAttempt;
  }

  hasCachedVaapiProbe(): boolean {
    return this.vaapiFallbackCache !== null;
  }

  shouldProbeVaapiAfterEarlyExit(): boolean {
    return (
      !this.hasCachedVaapiProbe() &&
      this.deps.mode === "auto" &&
      this.fallbackState.backend === "nvenc"
    );
  }

  // 生 Promise をそのまま返す。await 段数を増やすと早期終了経路の非同期完了順序がずれる。
  beginVaapiProbe(): Promise<GpuProbeResult> {
    return detectBestEncoderBackend(
      "vaapi",
      this.deps.gpuProbe,
      this.deps.explicitVaapiDevice,
      this.deps.explicitVaapiDriver,
    );
  }

  noteVaapiProbeSuccess(probe: GpuProbeResult): void {
    this.vaapiFallbackCache = probe;
  }

  // Spec: docs/specs/05-encoder-gpu.md#2.2
  // 早期クラッシュ時の降格進行。戻り値は当ラウンドのバックオフ遅延に使う attempt（増分前の値）。
  applyEarlyExitFallback(vaapiAvailable: boolean): number {
    const delayAttempt = this.fallbackState.retryAttempt;
    const nextStep = computeNextFallbackStep(this.fallbackState, vaapiAvailable);
    if (nextStep === null) {
      this.lastFallbackReason = `fixed_${this.activeBackend}_retry`;
      this.lastFallbackAt = new Date(this.deps.clock.nowMs()).toISOString();
      this.fallbackState = {
        ...this.fallbackState,
        retryAttempt: this.fallbackState.retryAttempt + 1,
      };
      return delayAttempt;
    }

    this.fallbackState = nextStep;
    this.activeBackend = nextStep.backend;
    if (nextStep.backend === "vaapi" && this.vaapiFallbackCache !== null) {
      this.vaapiDevice = this.vaapiFallbackCache.vaapiDevice;
      this.vaapiDriver = this.vaapiFallbackCache.vaapiDriver;
    } else if (nextStep.backend !== "vaapi") {
      this.vaapiDevice = null;
      this.vaapiDriver = null;
    }
    this.lastFallbackReason = `early_exit_${nextStep.backend}`;
    this.lastFallbackAt = new Date(this.deps.clock.nowMs()).toISOString();
    return nextStep.retryAttempt - 1;
  }

  markLateCrashRetry(): void {
    this.fallbackState = {
      ...this.fallbackState,
      retryAttempt: this.fallbackState.retryAttempt + 1,
    };
  }
}
