// Spec: docs/specs/04-client-playback-avsync.md#2.3
// 到着間隔・RTT サンプルからジッタ散布を推定し、適応遅延・停滞クッション・バッファリング状態を
// 算出する純粋推定器（I/O なし・決定論的）。同期計画（MasterSyncClock）とは独立した状態機械。

export const JITTER_STALL_CONSTANTS = {
  jitterDropoutExcludeMs: 850,
  jitterSpreadThresholdMs: 90,
  adaptiveDelayMinMs: 60,
  adaptiveDelayMaxMs: 240,
  adaptiveRiseMaxMsPerFrame: 20,
  adaptiveDecayMsPerSec: 20,
  stallIntervalThresholdMs: 120,
  stallCushionStepMs: 90,
  stallCushionMinMs: 180,
  stallCushionMaxMs: 450,
  stallQuietFramesForDecay: 8,
  sampleWindowSize: 60,
  minJitterSamples: 4,
} as const;

export interface JitterState {
  readonly adaptiveDelayMs: number;
  readonly stallCushionMs: number;
  readonly isBuffering: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function computeSpreadMs(values: readonly number[]): number {
  if (values.length < JITTER_STALL_CONSTANTS.minJitterSamples) {
    return 0;
  }
  return Math.max(0, percentile(values, 95) - percentile(values, 50));
}

export class JitterStallEstimator {
  private lastArrivalAtMs: number | null = null;
  private arrivalIntervalsMs: number[] = [];
  private rttSamplesMs: number[] = [];
  private lastRttMs: number | null = null;
  private adaptiveDelayMs = 0;
  private stallCushionMs = 0;
  private networkStallActive = false;
  private isBuffering = false;
  private bufferingStartedAtMs: number | null = null;
  private quietFrameStreak = 0;

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  recordArrival(nowMs: number, audioRunning: boolean): void {
    if (!Number.isFinite(nowMs)) {
      return;
    }
    if (this.lastArrivalAtMs === null) {
      this.lastArrivalAtMs = nowMs;
      return;
    }

    const intervalMs = Math.max(0, nowMs - this.lastArrivalAtMs);
    this.lastArrivalAtMs = nowMs;

    if (intervalMs <= JITTER_STALL_CONSTANTS.jitterDropoutExcludeMs) {
      this.arrivalIntervalsMs.push(intervalMs);
      if (this.arrivalIntervalsMs.length > JITTER_STALL_CONSTANTS.sampleWindowSize) {
        this.arrivalIntervalsMs.shift();
      }
    }

    this.updateAdaptiveDelay(intervalMs);
    this.updateStallCushion(intervalMs, audioRunning);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  recordRtt(rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs < 0) {
      return;
    }
    this.rttSamplesMs.push(rttMs);
    if (this.rttSamplesMs.length > JITTER_STALL_CONSTANTS.sampleWindowSize) {
      this.rttSamplesMs.shift();
    }
    this.lastRttMs = rttMs;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#4
  notifyVideoQueueEmpty(nowMs: number, audioRunning: boolean): void {
    // Static screen guard: ignore empty video queue while audio flows cleanly without active network stall.
    if (audioRunning && !this.networkStallActive) {
      this.isBuffering = false;
      this.bufferingStartedAtMs = null;
      return;
    }
    if (this.stallCushionMs <= 0) {
      return;
    }
    if (!this.isBuffering) {
      this.isBuffering = true;
      this.bufferingStartedAtMs = nowMs;
      return;
    }
    if (
      this.bufferingStartedAtMs !== null &&
      nowMs - this.bufferingStartedAtMs >= JITTER_STALL_CONSTANTS.stallCushionMaxMs
    ) {
      this.isBuffering = false;
      this.bufferingStartedAtMs = null;
    }
  }

  // 描画成功や静穏到着でバッファリング表示を即時解除する（クッション値そのものは減衰側で扱う）。
  clearBuffering(): void {
    this.isBuffering = false;
    this.bufferingStartedAtMs = null;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  getState(): JitterState {
    return {
      adaptiveDelayMs: this.adaptiveDelayMs,
      stallCushionMs: this.stallCushionMs,
      isBuffering: this.isBuffering,
    };
  }

  reset(): void {
    this.lastArrivalAtMs = null;
    this.arrivalIntervalsMs = [];
    this.rttSamplesMs = [];
    this.lastRttMs = null;
    this.adaptiveDelayMs = 0;
    this.stallCushionMs = 0;
    this.networkStallActive = false;
    this.isBuffering = false;
    this.bufferingStartedAtMs = null;
    this.quietFrameStreak = 0;
  }

  private updateAdaptiveDelay(intervalMs: number): void {
    const maxSpread = Math.max(
      computeSpreadMs(this.arrivalIntervalsMs),
      computeSpreadMs(this.rttSamplesMs),
    );
    const targetAdaptive =
      maxSpread >= JITTER_STALL_CONSTANTS.jitterSpreadThresholdMs
        ? clamp(
            Math.round(maxSpread),
            JITTER_STALL_CONSTANTS.adaptiveDelayMinMs,
            JITTER_STALL_CONSTANTS.adaptiveDelayMaxMs,
          )
        : 0;

    if (targetAdaptive > this.adaptiveDelayMs) {
      this.adaptiveDelayMs = Math.min(
        targetAdaptive,
        this.adaptiveDelayMs + JITTER_STALL_CONSTANTS.adaptiveRiseMaxMsPerFrame,
      );
    } else if (targetAdaptive < this.adaptiveDelayMs) {
      const decay = (JITTER_STALL_CONSTANTS.adaptiveDecayMsPerSec * intervalMs) / 1_000;
      this.adaptiveDelayMs = Math.max(targetAdaptive, this.adaptiveDelayMs - decay);
    }
  }

  private isOngoingTransferDelayIncreasing(): boolean {
    if (computeSpreadMs(this.rttSamplesMs) >= JITTER_STALL_CONSTANTS.jitterSpreadThresholdMs) {
      return true;
    }
    if (this.rttSamplesMs.length >= 2 && this.lastRttMs !== null) {
      const baselineRttMs = percentile(this.rttSamplesMs.slice(0, -1), 50);
      if (this.lastRttMs - baselineRttMs >= JITTER_STALL_CONSTANTS.jitterSpreadThresholdMs) {
        return true;
      }
    }
    return false;
  }

  private updateStallCushion(intervalMs: number, audioRunning: boolean): void {
    const transferDelayIncreasing = this.isOngoingTransferDelayIncreasing();
    if (
      intervalMs >= JITTER_STALL_CONSTANTS.stallIntervalThresholdMs &&
      (!audioRunning || transferDelayIncreasing)
    ) {
      this.quietFrameStreak = 0;
      this.networkStallActive = true;
      this.stallCushionMs =
        this.stallCushionMs === 0
          ? JITTER_STALL_CONSTANTS.stallCushionMinMs
          : Math.min(
              JITTER_STALL_CONSTANTS.stallCushionMaxMs,
              this.stallCushionMs + JITTER_STALL_CONSTANTS.stallCushionStepMs,
            );
      return;
    }

    if (intervalMs < JITTER_STALL_CONSTANTS.stallIntervalThresholdMs) {
      this.quietFrameStreak += 1;
      this.isBuffering = false;
      this.bufferingStartedAtMs = null;
      if (!transferDelayIncreasing) {
        this.networkStallActive = false;
      }
      if (
        this.quietFrameStreak >= JITTER_STALL_CONSTANTS.stallQuietFramesForDecay &&
        this.stallCushionMs > 0
      ) {
        const decay = (JITTER_STALL_CONSTANTS.adaptiveDecayMsPerSec * intervalMs) / 1_000;
        this.stallCushionMs = Math.max(0, this.stallCushionMs - decay);
      }
    }
  }
}
