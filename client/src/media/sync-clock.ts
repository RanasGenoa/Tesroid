import { PROTOCOL_TIMING, type PrimarySyncMetadata } from "@tesroid/shared";
import type { MasterClockSnapshot } from "./ports.js";

export type FrameSyncAction = "RENDER_NOW" | "REANCHOR_LIVE" | "WAIT" | "DROP_LATE";

export interface FrameSyncEvaluation {
  readonly action: FrameSyncAction;
  readonly waitMs: number;
  readonly signedDriftMs: number;
}

// getDiagnostics が返す読み取り専用診断（同期計画の実態を P6-diag で切り分けるためだけの付帯情報）。
export interface SyncClockDiagnostics {
  readonly plannedLeadMs: number | null;
  readonly plannedPtsUs: number | null;
  readonly sinceLastRenderMs: number | null;
  readonly masterSource: MasterClockSnapshot["source"];
}

export interface JitterState {
  readonly adaptiveDelayMs: number;
  readonly stallCushionMs: number;
  readonly isBuffering: boolean;
}

export const SYNC_CLOCK_CONSTANTS = {
  minRenderIntervalMs: 8,
  // strict 1x: 予定描画時刻が now + 2 ms 以内なら即描画窓とする（仕様 04 §2.3）。
  immediateRenderWindowMs: 2,
  // PLL マイクロ同期: 45 ms 以内は無補正、45〜150 ms は比例ゲインで ±0.75 ms/frame、
  // 150 ms 超は大ズレ安全網として ±2.0 ms/frame へ厳格クランプする（仕様 04 §2.3）。
  pllDeadzoneMs: 45,
  pllProportionalGainPerMs: 0.005,
  pllMaxShiftMsPerFrame: 0.75,
  pllLargeDriftThresholdMs: 150,
  pllLargeMaxShiftMsPerFrame: 2.0,
  // 後方 DROP・前方再アンカーの双方はこの境界を超える大ズレのみが対象（仕様 04 §2.3 AC-04/06）。
  // 後方は ±150 ms の大ズレ境界で破棄、前方は 1,500 ms でライブエッジ再アンカーする。
  reAnchorThresholdMs: 1_500,
  // 音声アンカー線形外挿の有効窓: 1.5 s 超は idle、10 s 以上古いアンカーは破棄する（仕様 04 §2.3）。
  audioExtrapolationMaxMs: 1_500,
  audioAnchorDiscardMs: 10_000,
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
  if (values.length < SYNC_CLOCK_CONSTANTS.minJitterSamples) {
    return 0;
  }
  return Math.max(0, percentile(values, 95) - percentile(values, 50));
}

interface StoredPrimaryRef {
  readonly primaryRenderedPts: number;
  readonly primaryFeedbackAgeMs: number;
  readonly receivedAtMs: number;
}

export class MasterSyncClock {
  private localAudioPtsUs: number | null = null;
  private localAudioUpdatedAtMs: number | null = null;
  private primaryRef: StoredPrimaryRef | null = null;

  private videoAnchorPtsUs: number | null = null;
  private videoAnchorAtMs: number | null = null;
  private lastRenderAtMs: number | null = null;
  // strict 1x ペースの直前予定描画時刻と対象 PTS。実 PTS 差分でのみ進める（仕様 04 §2.3）。
  private plannedRenderAtMs: number | null = null;
  private plannedPtsUs: number | null = null;

  private lastVideoArrivalAtMs: number | null = null;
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
  updateLocalAudioClock(audioPlaybackPtsUs: number, nowMs: number): void {
    if (!Number.isFinite(audioPlaybackPtsUs) || !Number.isFinite(nowMs)) {
      return;
    }
    this.localAudioPtsUs = audioPlaybackPtsUs;
    this.localAudioUpdatedAtMs = nowMs;
  }

  // 音声再アンカー実行後は旧再生位置の供給を即時 idle 化する。外挿値が残ると翌評価で
  // 同じ signedDrift が再現し再アンカーが連発する（仕様 04 §2.3 二次安全網の収束条件）。
  clearLocalAudioClock(): void {
    this.localAudioPtsUs = null;
    this.localAudioUpdatedAtMs = null;
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.4
  updateSecondaryPrimaryRef(metadata: PrimarySyncMetadata, nowMs: number): void {
    if (
      metadata.primaryRenderedPts === null ||
      metadata.primaryFeedbackAgeMs === null ||
      !Number.isFinite(metadata.primaryRenderedPts) ||
      !Number.isFinite(metadata.primaryFeedbackAgeMs) ||
      !Number.isFinite(nowMs)
    ) {
      this.primaryRef = null;
      return;
    }
    this.primaryRef = {
      primaryRenderedPts: metadata.primaryRenderedPts,
      primaryFeedbackAgeMs: metadata.primaryFeedbackAgeMs,
      receivedAtMs: nowMs,
    };
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  recordVideoArrival(nowMs: number, audioRunning: boolean): void {
    if (!Number.isFinite(nowMs)) {
      return;
    }
    if (this.lastVideoArrivalAtMs === null) {
      this.lastVideoArrivalAtMs = nowMs;
      return;
    }

    const intervalMs = Math.max(0, nowMs - this.lastVideoArrivalAtMs);
    this.lastVideoArrivalAtMs = nowMs;

    if (intervalMs <= SYNC_CLOCK_CONSTANTS.jitterDropoutExcludeMs) {
      this.arrivalIntervalsMs.push(intervalMs);
      if (this.arrivalIntervalsMs.length > SYNC_CLOCK_CONSTANTS.sampleWindowSize) {
        this.arrivalIntervalsMs.shift();
      }
    }

    this.updateAdaptiveDelay(intervalMs);
    this.updateStallCushion(intervalMs, audioRunning);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  recordRttSample(rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs < 0) {
      return;
    }
    this.rttSamplesMs.push(rttMs);
    if (this.rttSamplesMs.length > SYNC_CLOCK_CONSTANTS.sampleWindowSize) {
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
      nowMs - this.bufferingStartedAtMs >= SYNC_CLOCK_CONSTANTS.stallCushionMaxMs
    ) {
      this.isBuffering = false;
      this.bufferingStartedAtMs = null;
    }
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  recordFrameRendered(videoPtsUs: number, nowMs: number): void {
    if (!Number.isFinite(nowMs) || !Number.isFinite(videoPtsUs)) {
      return;
    }
    this.lastRenderAtMs = nowMs;
    if (this.videoAnchorPtsUs === null || this.videoAnchorAtMs === null) {
      this.videoAnchorPtsUs = videoPtsUs;
      this.videoAnchorAtMs = nowMs;
    }
    this.isBuffering = false;
    this.bufferingStartedAtMs = null;
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  evaluateVideoFrame(videoPtsUs: number, nowMs: number): FrameSyncEvaluation {
    const master = this.getMasterClockSnapshot(nowMs);
    if (master.valid && master.audioPlaybackPtsUs !== null) {
      const signedDriftMs = this.computeSignedAvDriftMs(videoPtsUs, master.audioPlaybackPtsUs);
      // 大ズレ安全網: 後方は −150 ms 境界超で破棄、前方は 1,500 ms 超で再アンカー即描画。
      // ±150 ms 以内の通常ドリフトはフレーム破棄なしで PLL 速度補正のみ収束させる（仕様 04 §2.3 AC-04/06）。
      if (signedDriftMs < -SYNC_CLOCK_CONSTANTS.pllLargeDriftThresholdMs) {
        // 破棄されるフレームが計画対象なら計画連鎖も終端。幽霊フレームへの延伸を遮断する（仕様 04 AC-25）。
        if (this.plannedPtsUs !== null && this.plannedPtsUs <= videoPtsUs) {
          this.plannedRenderAtMs = null;
          this.plannedPtsUs = null;
        }
        return { action: "DROP_LATE", waitMs: 0, signedDriftMs };
      }
      if (signedDriftMs > SYNC_CLOCK_CONSTANTS.reAnchorThresholdMs) {
        this.plannedRenderAtMs = null;
        this.plannedPtsUs = null;
        // 音声実再生クロック基準の大ズレは、映像即描画に加えて音声側の同時再アンカーを要する
        // （仕様 04 §2.3 二次安全網）。PRIMARY_REF（セカンダリ）は音声再生非稼働のため従来どおり。
        if (master.source === "LOCAL_AUDIO") {
          if (this.lastRenderAtMs !== null) {
            const remaining =
              SYNC_CLOCK_CONSTANTS.minRenderIntervalMs - (nowMs - this.lastRenderAtMs);
            if (remaining > 0) {
              return { action: "WAIT", waitMs: remaining, signedDriftMs };
            }
          }
          return { action: "REANCHOR_LIVE", waitMs: 0, signedDriftMs };
        }
        return this.applyMinRenderInterval(nowMs, signedDriftMs);
      }

      // strict 1x: 前フレーム予定描画時刻 + 実 PTS 差分で厳密に計算する。同一フレームの再評価は予定を保持する。
      const plannedRender = this.plannedRenderAtMs;
      const plannedPts = this.plannedPtsUs;
      const isSameFrame =
        plannedRender !== null && plannedPts !== null && videoPtsUs === plannedPts;
      let scheduledMs: number;
      if (isSameFrame && plannedRender !== null) {
        scheduledMs = plannedRender;
      } else if (plannedRender !== null && plannedPts !== null && videoPtsUs > plannedPts) {
        scheduledMs = plannedRender + (videoPtsUs - plannedPts) / 1_000;
      } else {
        scheduledMs = nowMs + Math.max(0, signedDriftMs);
      }

      // PLL マイクロ同期: デッドゾーン外のみ速度微小補正（フレーム破棄・音声再バッファなし）。
      // シフトはフレーム予定に対する 1 回分の delta であり、同一フレーム再評価での再加算は予定保持を壊すためスキップする。
      const absDrift = Math.abs(signedDriftMs);
      if (!isSameFrame && absDrift > SYNC_CLOCK_CONSTANTS.pllDeadzoneMs) {
        const maxShift =
          absDrift > SYNC_CLOCK_CONSTANTS.pllLargeDriftThresholdMs
            ? SYNC_CLOCK_CONSTANTS.pllLargeMaxShiftMsPerFrame
            : SYNC_CLOCK_CONSTANTS.pllMaxShiftMsPerFrame;
        const shiftMs = clamp(
          signedDriftMs * SYNC_CLOCK_CONSTANTS.pllProportionalGainPerMs,
          -maxShift,
          maxShift,
        );
        scheduledMs += shiftMs;
      }

      // 音声マスタークロック基準: デッドゾーンを超えて音声ターゲットより先描画しない。
      const audioTargetMs = nowMs + signedDriftMs;
      scheduledMs = Math.max(scheduledMs, audioTargetMs - SYNC_CLOCK_CONSTANTS.pllDeadzoneMs);

      if (
        this.plannedRenderAtMs === null ||
        this.plannedPtsUs === null ||
        videoPtsUs > this.plannedPtsUs
      ) {
        this.plannedRenderAtMs = Math.max(scheduledMs, nowMs);
        this.plannedPtsUs = videoPtsUs;
      }

      if (scheduledMs <= nowMs + SYNC_CLOCK_CONSTANTS.immediateRenderWindowMs) {
        return this.applyMinRenderInterval(nowMs, signedDriftMs);
      }
      return { action: "WAIT", waitMs: scheduledMs - nowMs, signedDriftMs };
    }

    if (this.videoAnchorPtsUs === null || this.videoAnchorAtMs === null) {
      return { action: "RENDER_NOW", waitMs: 0, signedDriftMs: 0 };
    }
    const expectedNowPtsUs =
      this.videoAnchorPtsUs + Math.max(0, nowMs - this.videoAnchorAtMs) * 1_000;
    const deltaMs = (videoPtsUs - expectedNowPtsUs) / 1_000;
    if (deltaMs > SYNC_CLOCK_CONSTANTS.reAnchorThresholdMs) {
      // 仕様 04 AC-19: 外挿窓超過は即再アンカーで即時描画（初回描画点固定の外挿による無限 WAIT を禁止）。
      this.videoAnchorPtsUs = videoPtsUs;
      this.videoAnchorAtMs = nowMs;
      return this.applyMinRenderInterval(nowMs, 0);
    }
    if (deltaMs > SYNC_CLOCK_CONSTANTS.immediateRenderWindowMs) {
      return { action: "WAIT", waitMs: deltaMs, signedDriftMs: 0 };
    }
    return this.applyMinRenderInterval(nowMs, 0);
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  computeSignedAvDriftMs(videoPtsUs: number, audioPtsUs: number): number {
    return (videoPtsUs - audioPtsUs) / 1_000;
  }

  // 同期計画の内部状態を読み取り専用で露出する（付帯診断のみ。制御経路は evaluateVideoFrame のまま）。
  getDiagnostics(nowMs: number): SyncClockDiagnostics {
    return {
      plannedLeadMs: this.plannedRenderAtMs === null ? null : this.plannedRenderAtMs - nowMs,
      plannedPtsUs: this.plannedPtsUs,
      sinceLastRenderMs: this.lastRenderAtMs === null ? null : nowMs - this.lastRenderAtMs,
      masterSource: this.getMasterClockSnapshot(nowMs).source,
    };
  }

  // 予定フレームが非描画経路（スロット eviction）で除去されたことを合図し、増分連鎖を終端する。
  // 除去範囲に計画対象が含まれない場合は予定を保持する（仕様 04 §2.3 計画妥当性、AC-24）。
  invalidateRenderPlanUpTo(maxRemovedPtsUs: number): void {
    if (this.plannedPtsUs !== null && this.plannedPtsUs <= maxRemovedPtsUs) {
      this.plannedRenderAtMs = null;
      this.plannedPtsUs = null;
    }
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  getMasterClockSnapshot(nowMs: number): MasterClockSnapshot {
    if (this.localAudioPtsUs !== null && this.localAudioUpdatedAtMs !== null) {
      const elapsedMs = Math.max(0, nowMs - this.localAudioUpdatedAtMs);
      // 10 s 以上古い音声アンカーは破棄し、線形外挿は 1.5 s 窓に限定する（超えは idle 扱い）。
      if (elapsedMs >= SYNC_CLOCK_CONSTANTS.audioAnchorDiscardMs) {
        this.localAudioPtsUs = null;
        this.localAudioUpdatedAtMs = null;
      } else if (elapsedMs <= SYNC_CLOCK_CONSTANTS.audioExtrapolationMaxMs) {
        return {
          audioPlaybackPtsUs: this.localAudioPtsUs + elapsedMs * 1_000,
          source: "LOCAL_AUDIO",
          valid: true,
        };
      }
    }

    if (this.primaryRef !== null) {
      const localOffsetMs = nowMs - this.primaryRef.receivedAtMs;
      const totalAgeMs = this.primaryRef.primaryFeedbackAgeMs + localOffsetMs;
      const validAge =
        this.primaryRef.primaryFeedbackAgeMs >= 0 &&
        this.primaryRef.primaryFeedbackAgeMs < PROTOCOL_TIMING.primaryFeedbackMaxAgeMs &&
        localOffsetMs >= PROTOCOL_TIMING.primaryFeedbackLocalOffsetMinMs &&
        localOffsetMs <= PROTOCOL_TIMING.primaryFeedbackLocalOffsetMaxMs &&
        totalAgeMs < PROTOCOL_TIMING.primaryFeedbackMaxAgeMs;
      if (validAge) {
        return {
          audioPlaybackPtsUs: this.primaryRef.primaryRenderedPts + totalAgeMs * 1_000,
          source: "PRIMARY_REF",
          valid: true,
        };
      }
    }

    return {
      audioPlaybackPtsUs: null,
      source: "NONE",
      valid: false,
    };
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  getJitterState(): JitterState {
    return {
      adaptiveDelayMs: this.adaptiveDelayMs,
      stallCushionMs: this.stallCushionMs,
      isBuffering: this.isBuffering,
    };
  }

  // Spec: docs/specs/04-client-playback-avsync.md#2.3
  reset(): void {
    this.localAudioPtsUs = null;
    this.localAudioUpdatedAtMs = null;
    this.primaryRef = null;
    this.videoAnchorPtsUs = null;
    this.videoAnchorAtMs = null;
    this.lastRenderAtMs = null;
    this.plannedRenderAtMs = null;
    this.plannedPtsUs = null;
    this.lastVideoArrivalAtMs = null;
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

  private applyMinRenderInterval(nowMs: number, signedDriftMs: number): FrameSyncEvaluation {
    if (this.lastRenderAtMs !== null) {
      const remaining = SYNC_CLOCK_CONSTANTS.minRenderIntervalMs - (nowMs - this.lastRenderAtMs);
      if (remaining > 0) {
        return { action: "WAIT", waitMs: remaining, signedDriftMs };
      }
    }
    return { action: "RENDER_NOW", waitMs: 0, signedDriftMs };
  }

  private updateAdaptiveDelay(intervalMs: number): void {
    const maxSpread = Math.max(
      computeSpreadMs(this.arrivalIntervalsMs),
      computeSpreadMs(this.rttSamplesMs),
    );
    const targetAdaptive =
      maxSpread >= SYNC_CLOCK_CONSTANTS.jitterSpreadThresholdMs
        ? clamp(
            Math.round(maxSpread),
            SYNC_CLOCK_CONSTANTS.adaptiveDelayMinMs,
            SYNC_CLOCK_CONSTANTS.adaptiveDelayMaxMs,
          )
        : 0;

    if (targetAdaptive > this.adaptiveDelayMs) {
      this.adaptiveDelayMs = Math.min(
        targetAdaptive,
        this.adaptiveDelayMs + SYNC_CLOCK_CONSTANTS.adaptiveRiseMaxMsPerFrame,
      );
    } else if (targetAdaptive < this.adaptiveDelayMs) {
      const decay = (SYNC_CLOCK_CONSTANTS.adaptiveDecayMsPerSec * intervalMs) / 1_000;
      this.adaptiveDelayMs = Math.max(targetAdaptive, this.adaptiveDelayMs - decay);
    }
  }

  private isOngoingTransferDelayIncreasing(): boolean {
    if (computeSpreadMs(this.rttSamplesMs) >= SYNC_CLOCK_CONSTANTS.jitterSpreadThresholdMs) {
      return true;
    }
    if (this.rttSamplesMs.length >= 2 && this.lastRttMs !== null) {
      const baselineRttMs = percentile(this.rttSamplesMs.slice(0, -1), 50);
      if (this.lastRttMs - baselineRttMs >= SYNC_CLOCK_CONSTANTS.jitterSpreadThresholdMs) {
        return true;
      }
    }
    return false;
  }

  private updateStallCushion(intervalMs: number, audioRunning: boolean): void {
    const transferDelayIncreasing = this.isOngoingTransferDelayIncreasing();
    if (
      intervalMs >= SYNC_CLOCK_CONSTANTS.stallIntervalThresholdMs &&
      (!audioRunning || transferDelayIncreasing)
    ) {
      this.quietFrameStreak = 0;
      this.networkStallActive = true;
      this.stallCushionMs =
        this.stallCushionMs === 0
          ? SYNC_CLOCK_CONSTANTS.stallCushionMinMs
          : Math.min(
              SYNC_CLOCK_CONSTANTS.stallCushionMaxMs,
              this.stallCushionMs + SYNC_CLOCK_CONSTANTS.stallCushionStepMs,
            );
      return;
    }

    if (intervalMs < SYNC_CLOCK_CONSTANTS.stallIntervalThresholdMs) {
      this.quietFrameStreak += 1;
      this.isBuffering = false;
      this.bufferingStartedAtMs = null;
      if (!transferDelayIncreasing) {
        this.networkStallActive = false;
      }
      if (
        this.quietFrameStreak >= SYNC_CLOCK_CONSTANTS.stallQuietFramesForDecay &&
        this.stallCushionMs > 0
      ) {
        const decay = (SYNC_CLOCK_CONSTANTS.adaptiveDecayMsPerSec * intervalMs) / 1_000;
        this.stallCushionMs = Math.max(0, this.stallCushionMs - decay);
      }
    }
  }
}
