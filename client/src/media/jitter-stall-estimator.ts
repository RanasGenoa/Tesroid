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
  // 回復追従の直近 RTT サブ窓（仕様 04 §2.3 / AC-31）。履歴窓（60 サンプル ≒ 60 秒）内に
  // 古いスパイクが残っても直近サンプルが健康ならラッチを減衰解除する。仕様 04 §6 のとおり
  // 暫定値で実機テレメトリによりキャリブレーションする。
  recentRttSubWindowSamples: 8,
  minJitterSamples: 4,
} as const;

export interface JitterState {
  readonly adaptiveDelayMs: number;
  readonly stallCushionMs: number;
  readonly isBuffering: boolean;
}

// 停滞検出とバッファリング表示は独立ラッチであり、(停滞, バッファリング) の 4 組合せすべてが
// 到達可能かつ観測可能。startedAtMs は BUFFERING 系 payload のみに存在し「開始時刻無しのバッファリング」を表現不能にする。
type JitterStallPhase =
  | { readonly kind: "NORMAL" }
  | { readonly kind: "STALL_DETECTED" }
  | { readonly kind: "BUFFERING"; readonly startedAtMs: number }
  | { readonly kind: "STALL_BUFFERING"; readonly startedAtMs: number };

function assertNever(value: never): never {
  throw new Error(`Unhandled jitter stall phase: ${JSON.stringify(value)}`);
}

function withStallActive(phase: JitterStallPhase): JitterStallPhase {
  switch (phase.kind) {
    case "NORMAL":
      return { kind: "STALL_DETECTED" };
    case "BUFFERING":
      return { kind: "STALL_BUFFERING", startedAtMs: phase.startedAtMs };
    case "STALL_DETECTED":
    case "STALL_BUFFERING":
      return phase;
    default:
      return assertNever(phase);
  }
}

function withStallCleared(phase: JitterStallPhase): JitterStallPhase {
  switch (phase.kind) {
    case "STALL_DETECTED":
      return { kind: "NORMAL" };
    case "STALL_BUFFERING":
      return { kind: "BUFFERING", startedAtMs: phase.startedAtMs };
    case "NORMAL":
    case "BUFFERING":
      return phase;
    default:
      return assertNever(phase);
  }
}

function withBufferingStarted(phase: JitterStallPhase, startedAtMs: number): JitterStallPhase {
  switch (phase.kind) {
    case "NORMAL":
      return { kind: "BUFFERING", startedAtMs };
    case "STALL_DETECTED":
      return { kind: "STALL_BUFFERING", startedAtMs };
    case "BUFFERING":
    case "STALL_BUFFERING":
      return phase;
    default:
      return assertNever(phase);
  }
}

function withBufferingCleared(phase: JitterStallPhase): JitterStallPhase {
  switch (phase.kind) {
    case "BUFFERING":
      return { kind: "NORMAL" };
    case "STALL_BUFFERING":
      return { kind: "STALL_DETECTED" };
    case "NORMAL":
    case "STALL_DETECTED":
      return phase;
    default:
      return assertNever(phase);
  }
}

function isStallActive(phase: JitterStallPhase): boolean {
  switch (phase.kind) {
    case "STALL_DETECTED":
    case "STALL_BUFFERING":
      return true;
    case "NORMAL":
    case "BUFFERING":
      return false;
    default:
      return assertNever(phase);
  }
}

function isBufferingPhase(phase: JitterStallPhase): boolean {
  switch (phase.kind) {
    case "BUFFERING":
    case "STALL_BUFFERING":
      return true;
    case "NORMAL":
    case "STALL_DETECTED":
      return false;
    default:
      return assertNever(phase);
  }
}

function bufferingStartedAtMs(phase: JitterStallPhase): number | null {
  switch (phase.kind) {
    case "BUFFERING":
    case "STALL_BUFFERING":
      return phase.startedAtMs;
    case "NORMAL":
    case "STALL_DETECTED":
      return null;
    default:
      return assertNever(phase);
  }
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
  private recentRttSamplesMs: number[] = [];
  private lastRttMs: number | null = null;
  private adaptiveDelayMs = 0;
  private stallCushionMs = 0;
  private phase: JitterStallPhase = { kind: "NORMAL" };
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
    this.recentRttSamplesMs.push(rttMs);
    if (this.recentRttSamplesMs.length > JITTER_STALL_CONSTANTS.recentRttSubWindowSamples) {
      this.recentRttSamplesMs.shift();
    }
    this.lastRttMs = rttMs;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#4
  notifyVideoQueueEmpty(nowMs: number, audioRunning: boolean): void {
    // Static screen guard: ignore empty video queue while audio flows cleanly without active network stall.
    if (audioRunning && !isStallActive(this.phase)) {
      this.phase = withBufferingCleared(this.phase);
      return;
    }
    if (this.stallCushionMs <= 0) {
      return;
    }
    if (!isBufferingPhase(this.phase)) {
      this.phase = withBufferingStarted(this.phase, nowMs);
      return;
    }
    const startedAtMs = bufferingStartedAtMs(this.phase);
    if (startedAtMs !== null && nowMs - startedAtMs >= JITTER_STALL_CONSTANTS.stallCushionMaxMs) {
      this.phase = withBufferingCleared(this.phase);
    }
  }

  // 描画成功や静穏到着でバッファリング表示を即時解除する（クッション値そのものは減衰側で扱う）。
  clearBuffering(): void {
    this.phase = withBufferingCleared(this.phase);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  getState(): JitterState {
    return {
      adaptiveDelayMs: this.adaptiveDelayMs,
      stallCushionMs: this.stallCushionMs,
      isBuffering: isBufferingPhase(this.phase),
    };
  }

  reset(): void {
    this.lastArrivalAtMs = null;
    this.arrivalIntervalsMs = [];
    this.rttSamplesMs = [];
    this.recentRttSamplesMs = [];
    this.lastRttMs = null;
    this.adaptiveDelayMs = 0;
    this.stallCushionMs = 0;
    this.phase = { kind: "NORMAL" };
    this.quietFrameStreak = 0;
  }

  private updateAdaptiveDelay(intervalMs: number): void {
    // 直近 RTT が健康なら履歴窓内の古いスパイクを目標から除外する（仕様 04 §2.3 / AC-31 回復追従）。
    // サンプル不足時は従来どおり履歴窓判定で保護を維持する。
    const rttSpreadMs = this.isRecentRttHealthy() ? 0 : computeSpreadMs(this.rttSamplesMs);
    const maxSpread = Math.max(computeSpreadMs(this.arrivalIntervalsMs), rttSpreadMs);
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

  private isTransferDelayIncreasingIn(window: readonly number[]): boolean {
    if (computeSpreadMs(window) >= JITTER_STALL_CONSTANTS.jitterSpreadThresholdMs) {
      return true;
    }
    if (window.length >= 2 && this.lastRttMs !== null) {
      const baselineRttMs = percentile(window.slice(0, -1), 50);
      if (this.lastRttMs - baselineRttMs >= JITTER_STALL_CONSTANTS.jitterSpreadThresholdMs) {
        return true;
      }
    }
    return false;
  }

  private isOngoingTransferDelayIncreasing(): boolean {
    return this.isTransferDelayIncreasingIn(this.rttSamplesMs);
  }

  // 回復追従（仕様 04 §2.3 / AC-31）: 直近 RTT サブ窓が健康であれば、履歴窓内に古いスパイクが
  // 残っていても停滞ラッチ・適応遅延を減衰解除する。サンプル不足時は unhealthy 扱いで従来挙動。
  private isRecentRttHealthy(): boolean {
    if (this.recentRttSamplesMs.length < JITTER_STALL_CONSTANTS.minJitterSamples) {
      return false;
    }
    return !this.isTransferDelayIncreasingIn(this.recentRttSamplesMs);
  }

  private updateStallCushion(intervalMs: number, audioRunning: boolean): void {
    const transferDelayIncreasing =
      !this.isRecentRttHealthy() && this.isOngoingTransferDelayIncreasing();
    if (
      intervalMs >= JITTER_STALL_CONSTANTS.stallIntervalThresholdMs &&
      (!audioRunning || transferDelayIncreasing)
    ) {
      this.quietFrameStreak = 0;
      this.phase = withStallActive(this.phase);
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
      this.phase = withBufferingCleared(this.phase);
      if (!transferDelayIncreasing) {
        this.phase = withStallCleared(this.phase);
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
