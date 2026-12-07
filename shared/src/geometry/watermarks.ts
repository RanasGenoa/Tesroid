import { STREAM_BOUNDS } from "../settings/constants.js";

export const LIVE_HYSTERESIS_BOUNDS = {
  windowSeconds: 3.0,
  minHighWaterBytes: 512 * 1024,
  maxHighWaterBytes: 1_536 * 1024,
  minLowWaterBytes: 96 * 1024,
  lowWaterRatio: 0.2,
  audioMaxBufferedBytes: 2 * 1024 * 1024,
} as const;

// Spec: docs/specs/04-client-playback-avsync.md#2.1
export const LIVE_FLOW_CONSTANTS = {
  // LIVE 描画スロットのフレーム数上限（ライブ端近傍の浅いスロット）。AC-29 の投入予算
  // （前方ドリフト WAIT 中先頭の push 超過 eviction 抑止）はこの値と整合させる。
  // §6 のとおり暫定値で、実機テレメトリ（av_drift / video_long_wait / slot_evict）によりキャリブレーションする。
  renderSlotMaxFrames: 16,
} as const;

export const CATCHUP_FLOW_CONSTANTS = {
  ringBufferMaxSeconds: 60,
  ringBufferMaxBytes: 48 * 1024 * 1024,
  // 復号後描画スロットのフレーム数上限（浅いスロット。byte/duration 管理は pre-decode 層、Plan 003 D4・仕様 04 §2.1）。
  renderSlotMaxFrames: 16,
  // セカンダリ参加時: プライマリの再生位置がライブ端からこの値以上後方なら、プライマリ確認済み PTS 付近から追っかけ開始（仕様 02 §2.2）。
  secondaryJoinCatchupMinLagMs: 300,
  maxQueueFrames: 6_600,
  minWindowMs: 400,
  minCongestedWindowMs: 2_500,
  drainRateCongestionThreshold: 0.85,
  ewmaAlpha: 0.3,
  consecutiveStallThreshold: 3,
  healthySocketGuardBytes: 128 * 1024,
  congestedSocketGuardMinBytes: 32 * 1024,
  congestedSocketGuardMaxBytes: 64 * 1024,
  healthyBurstIntervalMs: 2,
  congestedBurstIntervalMs: 10,
  progressWindowMinMs: 250,
  progressWindowMaxMs: 5_000,
  maxDrainRate: 20,
  keyframeLookbackMaxMs: 5_000,
  backlogDurationMultiplier: 2,
  minBacklogDurationMs: 30_000,
  // 供給窓（実効ウィンドウ）と破棄窓の厳密分離幅。ゲート粒度・バースト・フィードバック遅延による
  // 超過は GOP 2 本分以内に収まるため、この範囲の先取りでは GOP を落とさない（Plan 004 案 (a-1)）。
  clientAccumulateHeadroomMs: 4_000,
} as const;

export const BUFFER_HOLD_CONSTANTS = {
  // サーバー側バッファリング（ローカル保持 L を除いたサーバー残量 S）の時間上限（秒）。
  // targetBufferMs（0〜30 秒）に依存しない固定値（L 最大 30 秒 ＋ S 最大 10 秒 ＝ 合計最大 40 秒）。
  maxServerBufferSeconds: 10,
  // 容量安全網: 未消費バイト数が ringBufferMaxBytes × 0.85 に達した場合も BUFFER_HOLD を発動する。
  triggerByteRatio: 0.85,
  // 正規化発動閾値: max(S / maxServerBufferSeconds, unconsumedBytes / (maxBytes × triggerByteRatio)) >= 1.0 で発動。
  triggerOccupancyRatio: 1.0,
  // 解除（HOLD_DRAINED）時の許容残量（ms）。
  // HOLD_DRAINED は streamEpoch 進行＋クライアントキュー破棄を伴うため、ローカル保持 L も含めて
  // キッチリ再生し切る直前（250 ms = PLAYBACK_FEEDBACK 1 周期相当）まで待ってから解除し映像飛びを防ぐ。
  resumeRemainingMs: 250,
  defaultExpireMinutes: 10,
  minExpireMinutes: 1,
} as const;

// Spec: docs/specs/03-streaming-transport.md#2.4
export const LIVE_LAG_MIGRATION_CONSTANTS = {
  maxThresholdMs: 2_000,
  minThresholdMs: 800,
  targetBufferRatio: 0.8,
  // 単発スパイク除外デバウンス（フィードバック 250 ms の 2 周期相当）。暫定値は仕様 03 §6 参照。
  sustainMs: 500,
} as const;

// Spec: docs/specs/04-client-playback-avsync.md#2.1
export const VIDEO_FEED_DEPTH_CONSTANTS = {
  minFrames: 14,
  maxFrames: 24,
  fpsDivisor: 3,
  // サーバー高水位未満でクライアントへ到達しうる最大バースト深度の典型上限 + ジッタマージン（Spec 04 §2.1 / AC-32）。
  liveRetainCoverageMs: 3_500,
  // サポート FPS 範囲（STREAM_BOUNDS.fps [24, 60]）外に対する整合クランプ上限。
  coverageMaxFrames: 240,
  errorRecoveryDelayMs: 150,
} as const;

// Spec: docs/specs/04-client-playback-avsync.md#2.1
export function calculateVideoFeedDepthLimit(targetFps: number): number {
  if (!Number.isFinite(targetFps) || targetFps <= 0) {
    return VIDEO_FEED_DEPTH_CONSTANTS.minFrames;
  }
  const legacy = clamp(
    Math.round(targetFps / VIDEO_FEED_DEPTH_CONSTANTS.fpsDivisor),
    VIDEO_FEED_DEPTH_CONSTANTS.minFrames,
    VIDEO_FEED_DEPTH_CONSTANTS.maxFrames,
  );
  // 総保持幅（上限 + 描画スロット）× フレーム間隔 ≥ coverage を保証し、再アンカー帯域内の
  // バーストで受理ゲートを閉じない（pre-decode 層の GOP 途中閉鎖ループ抑止、Spec 04 AC-32）。
  // 受理検査深度は backlog + decodeQueueSize（inFlight ≥ 1）かつ厳密不等式で判定するため、
  // +2 のグラニュリティ補正で coverage が実際に成立する（決定論的シミュレーションで確定、Plan 005 §4.5）。
  const coverage =
    Math.ceil((VIDEO_FEED_DEPTH_CONSTANTS.liveRetainCoverageMs * targetFps) / 1_000) -
    LIVE_FLOW_CONSTANTS.renderSlotMaxFrames +
    2;
  return clamp(
    Math.max(legacy, coverage),
    VIDEO_FEED_DEPTH_CONSTANTS.minFrames,
    VIDEO_FEED_DEPTH_CONSTANTS.coverageMaxFrames,
  );
}

export interface LiveWatermarks {
  readonly highWaterBytes: number;
  readonly lowWaterBytes: number;
}

export interface CatchupFlowProfile {
  readonly congested: boolean;
  readonly effectiveWindowMs: number;
  readonly socketGuardBytes: number;
  readonly burstIntervalMs: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function nonNegativeFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

// Spec: docs/specs/03-streaming-transport.md#2.3
export function calculateLiveWatermarks(videoBitrateBps: number): LiveWatermarks {
  const rawHighBytes =
    Number.isFinite(videoBitrateBps) && videoBitrateBps > 0
      ? Math.round((videoBitrateBps / 8) * LIVE_HYSTERESIS_BOUNDS.windowSeconds)
      : 0;
  const highWaterBytes = clamp(
    rawHighBytes,
    LIVE_HYSTERESIS_BOUNDS.minHighWaterBytes,
    LIVE_HYSTERESIS_BOUNDS.maxHighWaterBytes,
  );
  const lowWaterBytes = Math.max(
    LIVE_HYSTERESIS_BOUNDS.minLowWaterBytes,
    Math.round(highWaterBytes * LIVE_HYSTERESIS_BOUNDS.lowWaterRatio),
  );
  return { highWaterBytes, lowWaterBytes };
}

export interface UnconsumedOccupancyInput {
  readonly latestGeneratedPtsUs: bigint | null;
  readonly primaryConfirmedPtsUs: bigint | null;
  /** クライアント側の現在（または切断直前の）ローカル保持量（ms）。max(videoBufferedMs, audioBufferedMs)。 */
  readonly clientBufferedMs?: number | null;
  readonly unconsumedBytes: number;
  /** サーバー側バッファリング時間上限（秒）。既定は BUFFER_HOLD_CONSTANTS.maxServerBufferSeconds (10)。 */
  readonly maxServerBufferSeconds?: number;
  readonly maxBytes: number;
}

// Spec: docs/specs/03-streaming-transport.md#2.4
// サーバー側残量 S = max(0, (latest - confirmed) - clientBufferedMs) の 10 秒上限に対する比率と、
// 容量安全網（maxBytes × 0.85）に対する比率の最大値を返す（>= 1.0 で BUFFER_HOLD 発動）。
export function calculateBufferHoldOccupancy(input: UnconsumedOccupancyInput): number {
  if (input.primaryConfirmedPtsUs === null || input.latestGeneratedPtsUs === null) {
    return 0;
  }
  const serverCapSec =
    input.maxServerBufferSeconds !== undefined
      ? nonNegativeFinite(input.maxServerBufferSeconds)
      : BUFFER_HOLD_CONSTANTS.maxServerBufferSeconds;
  const maxServerDurationMs = serverCapSec * 1_000;
  const maxByteCap = nonNegativeFinite(input.maxBytes) * BUFFER_HOLD_CONSTANTS.triggerByteRatio;

  const totalUnconsumedMs =
    input.latestGeneratedPtsUs > input.primaryConfirmedPtsUs
      ? Number(input.latestGeneratedPtsUs - input.primaryConfirmedPtsUs) / 1_000
      : 0;
  const clientBufMs =
    input.clientBufferedMs !== undefined && input.clientBufferedMs !== null
      ? nonNegativeFinite(input.clientBufferedMs)
      : 0;
  const serverRemainingMs = Math.max(0, totalUnconsumedMs - clientBufMs);

  const timeRatio = maxServerDurationMs > 0 ? serverRemainingMs / maxServerDurationMs : 0;
  const byteRatio = maxByteCap > 0 ? nonNegativeFinite(input.unconsumedBytes) / maxByteCap : 0;
  return Math.max(0, timeRatio, byteRatio);
}

export interface BufferHoldResumeInput {
  readonly latestGeneratedPtsUs: bigint | null;
  readonly primaryConfirmedPtsUs: bigint | null;
  readonly clientBufferedMs: number | null;
  readonly catchupQueueDrained: boolean;
  readonly resumeRemainingMs?: number;
}

// Spec: docs/specs/03-streaming-transport.md#2.4
// BUFFER_HOLD 解除（HOLD_DRAINED）は streamEpoch 進行＋クライアントキュー破棄を伴うため、
// サーバー未送出キュー空（catchupQueueDrained）かつ全体未消費残量（L + S）および
// クライアント報告ローカル残量（L）がいずれも resumeRemainingMs（既定 250 ms）以下まで
// 再生し切った時点で初めて true を返し、映像飛びを防ぐ。
export function shouldResumeFromBufferHold(input: BufferHoldResumeInput): boolean {
  if (!input.catchupQueueDrained) {
    return false;
  }
  if (input.primaryConfirmedPtsUs === null || input.latestGeneratedPtsUs === null) {
    return false;
  }
  const thresholdMs =
    input.resumeRemainingMs !== undefined
      ? nonNegativeFinite(input.resumeRemainingMs)
      : BUFFER_HOLD_CONSTANTS.resumeRemainingMs;
  const totalRemainingMs =
    input.latestGeneratedPtsUs > input.primaryConfirmedPtsUs
      ? Number(input.latestGeneratedPtsUs - input.primaryConfirmedPtsUs) / 1_000
      : 0;
  if (totalRemainingMs > thresholdMs) {
    return false;
  }
  if (input.clientBufferedMs !== null && nonNegativeFinite(input.clientBufferedMs) > thresholdMs) {
    return false;
  }
  return true;
}

// Spec: docs/specs/03-streaming-transport.md#2.4
export function calculateCatchupFlowProfile(
  targetBufferMs: number,
  drainRate: number,
  consecutiveStalls: number,
): CatchupFlowProfile {
  const baseTarget = Math.max(
    CATCHUP_FLOW_CONSTANTS.minWindowMs,
    Math.round(nonNegativeFinite(targetBufferMs)),
  );
  const clampedRate = Number.isFinite(drainRate)
    ? clamp(drainRate, 0, CATCHUP_FLOW_CONSTANTS.maxDrainRate)
    : 1;
  const stalls = Number.isFinite(consecutiveStalls)
    ? Math.max(0, Math.floor(consecutiveStalls))
    : 0;

  const congested =
    clampedRate < CATCHUP_FLOW_CONSTANTS.drainRateCongestionThreshold ||
    stalls >= CATCHUP_FLOW_CONSTANTS.consecutiveStallThreshold;

  if (!congested) {
    return {
      congested: false,
      effectiveWindowMs: baseTarget,
      socketGuardBytes: CATCHUP_FLOW_CONSTANTS.healthySocketGuardBytes,
      burstIntervalMs: CATCHUP_FLOW_CONSTANTS.healthyBurstIntervalMs,
    };
  }

  const effectiveWindowMs = Math.min(
    baseTarget,
    Math.max(CATCHUP_FLOW_CONSTANTS.minCongestedWindowMs, Math.round(baseTarget * clampedRate)),
  );

  const minGuard = CATCHUP_FLOW_CONSTANTS.congestedSocketGuardMinBytes;
  const maxGuard = CATCHUP_FLOW_CONSTANTS.congestedSocketGuardMaxBytes;
  const socketGuardBytes =
    stalls >= CATCHUP_FLOW_CONSTANTS.consecutiveStallThreshold
      ? minGuard
      : clamp(
          Math.round(
            minGuard +
              (maxGuard - minGuard) *
                clamp(clampedRate / CATCHUP_FLOW_CONSTANTS.drainRateCongestionThreshold, 0, 1),
          ),
          minGuard,
          maxGuard,
        );

  return {
    congested: true,
    effectiveWindowMs,
    socketGuardBytes,
    burstIntervalMs: CATCHUP_FLOW_CONSTANTS.congestedBurstIntervalMs,
  };
}

// Spec: docs/specs/03-streaming-transport.md#2.4
export function calculateCatchupMaxBacklogMs(targetBufferMs: number): number {
  return Math.max(
    CATCHUP_FLOW_CONSTANTS.backlogDurationMultiplier * nonNegativeFinite(targetBufferMs),
    CATCHUP_FLOW_CONSTANTS.minBacklogDurationMs,
  );
}

// Spec: docs/specs/04-client-playback-avsync.md#2.1
export function calculateClientAccumulateMaxDepthMs(targetBufferMs: number): number {
  const baseTarget = Number.isFinite(targetBufferMs) ? Math.max(0, targetBufferMs) : 0;
  return baseTarget + CATCHUP_FLOW_CONSTANTS.clientAccumulateHeadroomMs;
}

// Spec: docs/specs/03-streaming-transport.md#2.4
// エンドツーエンド実滞留のタイムシフト移行閾値。targetBufferMs <= 0 では無効（低遅延 3 条件）。
// BUFFER_HOLD のサーバー側発動上限（maxServerBufferSeconds、既定 10 秒）未満を min で構造保証し
// 「滞留蓄積 → 移行 → 排水」の順序を守る。
export function calculateLiveLagMigrationThresholdMs(
  targetBufferMs: number,
  maxServerBufferSeconds: number = BUFFER_HOLD_CONSTANTS.maxServerBufferSeconds,
): number | null {
  if (!Number.isFinite(targetBufferMs) || targetBufferMs <= 0) {
    return null;
  }
  const base = clamp(
    Math.round(targetBufferMs * LIVE_LAG_MIGRATION_CONSTANTS.targetBufferRatio),
    LIVE_LAG_MIGRATION_CONSTANTS.minThresholdMs,
    LIVE_LAG_MIGRATION_CONSTANTS.maxThresholdMs,
  );
  const holdCeilingMs = nonNegativeFinite(maxServerBufferSeconds) * 1_000;
  // hold 発動時間と等値の競合を構造的に排除し、厳密に未満とする（仕様 03 §2.4 の順序保証）。
  return Math.min(base, Math.max(0, holdCeilingMs - 1));
}

// Spec: docs/specs/04-client-playback-avsync.md#2.1
// 映像ローカルバッファの単一計算（PLAYBACK_FEEDBACK と getStatsSnapshot で共有。AC-40）。
export function calculateEffectiveVideoBufferedMs(
  decodedSlotBufferedMs: number,
  preDecodePtsDepthMs: number,
): number {
  const slot = Number.isFinite(decodedSlotBufferedMs) ? Math.max(0, decodedSlotBufferedMs) : 0;
  const preDecode = Number.isFinite(preDecodePtsDepthMs) ? Math.max(0, preDecodePtsDepthMs) : 0;
  return slot + preDecode;
}

export interface CatchupQueueEntryMeta {
  readonly mediaType: "video" | "audio";
  readonly isKeyframe: boolean;
  readonly ptsUs: bigint;
}

// head 側 GOP 単位間引きの削除件数（0 = 間引き不要）。フレーム絶対上限と
// max(2×目標バッファ, 30 秒) 超過を、キーフレーム境界で先頭から詰める既存意味論の純関数化。
// Spec: docs/specs/03-streaming-transport.md#2.4
export function calculateCatchupBacklogTrimCount(
  entries: readonly CatchupQueueEntryMeta[],
  targetBufferMs: number,
): number {
  const maxDurationUs = BigInt(calculateCatchupMaxBacklogMs(targetBufferMs)) * 1_000n;
  let head = 0;
  while (head < entries.length) {
    const oldest = entries[head];
    const latest = entries[entries.length - 1];
    const overFrameCap = entries.length - head > CATCHUP_FLOW_CONSTANTS.maxQueueFrames;
    const overDuration =
      oldest !== undefined && latest !== undefined && latest.ptsUs - oldest.ptsUs > maxDurationUs;

    if (!overFrameCap && !overDuration) {
      break;
    }

    let firstKeyframeIndex = -1;
    let secondKeyframeIndex = -1;
    for (let i = head; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined || entry.mediaType !== "video" || !entry.isKeyframe) {
        continue;
      }
      if (firstKeyframeIndex === -1) {
        firstKeyframeIndex = i;
      } else {
        secondKeyframeIndex = i;
        break;
      }
    }

    if (secondKeyframeIndex !== -1) {
      head = secondKeyframeIndex;
      continue;
    }
    if (firstKeyframeIndex > head) {
      head = firstKeyframeIndex;
      continue;
    }
    if (overFrameCap) {
      head += 1;
      continue;
    }
    break;
  }
  return head;
}

// 実効フローゲート基準点。trim 非発動（resume anchor ≤ confirmed）時は confirmed と一致し従来挙動と同一。
// Spec: docs/specs/03-streaming-transport.md#2.4
export function resolveCatchupFlowAnchorPtsUs(
  confirmedPtsUs: bigint | null,
  resumeAnchorPtsUs: bigint | null,
): bigint | null {
  if (confirmedPtsUs === null) {
    return resumeAnchorPtsUs;
  }
  if (resumeAnchorPtsUs === null) {
    return confirmedPtsUs;
  }
  return confirmedPtsUs > resumeAnchorPtsUs ? confirmedPtsUs : resumeAnchorPtsUs;
}

// 送出可否 = max(entry PTS − 基準点, クライアント滞留) ≤ 実効ウィンドウ。
// 基準点未知（drain 未開始）のみ素通しし、滞留未知でも entry PTS 上限は適用する。
// Spec: docs/specs/03-streaming-transport.md#2.4
export interface CatchupFlowGateInput {
  readonly entryPtsUs: bigint;
  readonly anchorPtsUs: bigint | null;
  readonly clientBufferedMs: number | null;
  readonly effectiveWindowMs: number;
}

export function evaluateCatchupFlowGate(input: CatchupFlowGateInput): boolean {
  if (input.anchorPtsUs === null) {
    return true;
  }
  const aheadPtsMs =
    input.entryPtsUs > input.anchorPtsUs ? Number(input.entryPtsUs - input.anchorPtsUs) / 1_000 : 0;
  const clientBufferedMs =
    input.clientBufferedMs === null ? 0 : nonNegativeFinite(input.clientBufferedMs);
  return Math.max(aheadPtsMs, clientBufferedMs) <= input.effectiveWindowMs;
}

// Spec: docs/specs/03-streaming-transport.md#2.6
export function calculateServerRemainingBufferMs(
  serverLagMs: number,
  clientVideoBufferedMs: number,
  clientAudioBufferedMs: number,
): number {
  const lag = nonNegativeFinite(serverLagMs);
  const videoBuf = nonNegativeFinite(clientVideoBufferedMs);
  const audioBuf = nonNegativeFinite(clientAudioBufferedMs);
  return Math.max(0, lag - Math.max(videoBuf, audioBuf));
}

// Spec: docs/specs/10-power-lifecycle.md#2.4
export function calculateAutoSleepDelayMs(autoSleepMinutes: number): number | null {
  if (!Number.isFinite(autoSleepMinutes) || autoSleepMinutes <= 0) {
    return null;
  }

  return Math.max(STREAM_BOUNDS.autoSleepMinutes.minDelayMs, Math.round(autoSleepMinutes * 60_000));
}
