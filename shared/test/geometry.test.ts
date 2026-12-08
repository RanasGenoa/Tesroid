import {
  alignEncodeDimensions,
  alignLayoutDimensions,
  BUFFER_HOLD_CONSTANTS,
  CATCHUP_FLOW_CONSTANTS,
  type CatchupQueueEntryMeta,
  calculateAutoSleepDelayMs,
  calculateBufferHoldOccupancy,
  calculateCatchupBacklogTrimCount,
  calculateCatchupFlowProfile,
  calculateCatchupMaxBacklogMs,
  calculateClientAccumulateMaxDepthMs,
  calculateEffectiveVideoBufferedMs,
  calculateLiveLagMigrationThresholdMs,
  calculateLiveWatermarks,
  calculateServerRemainingBufferMs,
  computeContainRect,
  evaluateCatchupFlowGate,
  mapTouchToStreamCoordinates,
  resolveCatchupFlowAnchorPtsUs,
  shouldResumeFromBufferHold,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";

describe("shared/geometry (Spec 03, 05, 06, 10)", () => {
  it("Spec 03 §2.1 & Spec 05 AC-02: aligns layout width to 8px (>=640), height to 2px ([360, min(1080, maxSize)]), and clamps DPR to [1.25, 1.5] when width < 1000", () => {
    const smallWindow = alignLayoutDimensions({
      width: 773,
      height: 553,
      dpr: 1.53,
      maxSize: 1_280,
    });
    expect(smallWindow).toEqual({ width: 1_160, height: 830 });
    expect(smallWindow.width % 8).toBe(0);
    expect(smallWindow.height % 2).toBe(0);

    // Different DPR (e.g. 1.2x) clamps to 1.25x instead of assuming hardcoded 1.53
    const lowDprWindow = alignLayoutDimensions({
      width: 773,
      height: 553,
      dpr: 1.1,
      maxSize: 1_280,
    });
    expect(lowDprWindow).toEqual({ width: 960, height: 690 });

    // Unspecified DPR when width < 1000 uses fallback 1.35x
    const fallbackDprWindow = alignLayoutDimensions({
      width: 800,
      height: 600,
    });
    expect(fallbackDprWindow).toEqual({ width: 1_080, height: 810 });

    // Floor & ceiling bounds
    expect(alignLayoutDimensions({ width: 400, height: 200, maxSize: 1_280 })).toEqual({
      width: 640,
      height: 360,
    });
    expect(alignLayoutDimensions({ width: 1_920, height: 1_200, maxSize: 1_920 })).toEqual({
      width: 1_920,
      height: 1_080,
    });
    expect(alignLayoutDimensions({ width: 1_920, height: 1_080, maxSize: 960 })).toEqual({
      width: 960,
      height: 540,
    });
  });

  it("Spec 05 AC-03: scales layout 966x752 with 0.65x lightweight profile to 624x488 across all encoder backends", () => {
    const scaled = alignEncodeDimensions({ width: 966, height: 752 }, 0.65);
    expect(scaled).toEqual({ width: 624, height: 488 });
    expect(scaled.width % 8).toBe(0);
    expect(scaled.height % 2).toBe(0);

    // scale >= 1.0 keeps original layout dimensions without scaling
    expect(alignEncodeDimensions({ width: 966, height: 752 }, 1.0)).toEqual({
      width: 966,
      height: 752,
    });

    // Clamps below minScale (0.4) and respects minimum 320x240 bounds
    expect(alignEncodeDimensions({ width: 640, height: 360 }, 0.1)).toEqual({
      width: 320,
      height: 240,
    });
  });

  it("Spec 06 AC-02: computes object-fit: contain rect and maps client touch coordinates while excluding letterbox/pillarbox margins and top 20px guard", () => {
    // Letterbox: 16:9 stream in 800x600 viewport -> drawWidth=800, drawHeight=450, offsetY=75
    const letterbox = computeContainRect(800, 600, 1280, 720);
    expect(letterbox).toEqual({ offsetX: 0, offsetY: 75, drawWidth: 800, drawHeight: 450 });

    // Top 20px guard ignores touch at or above y=20
    expect(mapTouchToStreamCoordinates(400, 20, 800, 600, 1280, 720)).toBeNull();
    expect(mapTouchToStreamCoordinates(400, 5, 800, 600, 1280, 720)).toBeNull();

    // Touch inside active image maps accurately
    const insideCenter = mapTouchToStreamCoordinates(400, 300, 800, 600, 1280, 720);
    expect(insideCenter).toEqual({ x: 640, y: 360, inside: true });

    // Touch in bottom letterbox margin reports inside: false and clamps y to streamHeight
    const bottomMargin = mapTouchToStreamCoordinates(400, 560, 800, 600, 1280, 720);
    expect(bottomMargin).toEqual({ x: 640, y: 720, inside: false });

    // Pillarbox: 4:3 stream in 1000x500 viewport -> drawHeight=500, drawWidth=666.666..., offsetX=166.666...
    const pillar = computeContainRect(1000, 500, 800, 600);
    expect(pillar.offsetY).toBe(0);
    expect(pillar.drawHeight).toBe(500);
    expect(pillar.drawWidth).toBeCloseTo(666.6667, 3);
    expect(mapTouchToStreamCoordinates(50, 250, 1000, 500, 800, 600)).toEqual({
      x: 0,
      y: 300,
      inside: false,
    });
  });

  it("Spec 06 §4.1: safely ignores touch mapping when viewport or stream dimensions are <= 0", () => {
    expect(computeContainRect(0, 600, 1280, 720)).toEqual({
      offsetX: 0,
      offsetY: 0,
      drawWidth: 0,
      drawHeight: 0,
    });
    expect(mapTouchToStreamCoordinates(100, 100, 0, 600, 1280, 720)).toBeNull();
    expect(mapTouchToStreamCoordinates(100, 100, 800, -1, 1280, 720)).toBeNull();
    expect(mapTouchToStreamCoordinates(100, 100, 800, 600, 0, 720)).toBeNull();
    expect(mapTouchToStreamCoordinates(100, 100, 800, 600, 1280, 0)).toBeNull();
  });

  it("Spec 03 AC-02: calculates bitrate-linked LIVE highWaterBytes [512 KiB, 1536 KiB] and lowWaterBytes max(96 KiB, 20% of high)", () => {
    // 250 kbps -> (250000/8)*3 = 93750 -> clamped to 512 KiB; 20% = 104858 (> 96 KiB)
    expect(calculateLiveWatermarks(250_000)).toEqual({
      highWaterBytes: 512 * 1024,
      lowWaterBytes: Math.round(512 * 1024 * 0.2),
    });

    // 2 Mbps -> (2000000/8)*3 = 750000 bytes; 20% = 150000 bytes
    expect(calculateLiveWatermarks(2_000_000)).toEqual({
      highWaterBytes: 750_000,
      lowWaterBytes: 150_000,
    });

    // 10 Mbps -> clamped to 1536 KiB
    expect(calculateLiveWatermarks(10_000_000)).toEqual({
      highWaterBytes: 1_536 * 1024,
      lowWaterBytes: Math.round(1_536 * 1024 * 0.2),
    });
  });

  it("Spec 03 AC-08: adapts CATCHUP window, socket guard (32-64 KiB vs 128 KiB), and burst interval (10ms vs 2ms) when drainRate < 0.85x or stalls >= 3", () => {
    expect(calculateCatchupFlowProfile(10_000, 1.0, 0)).toEqual({
      congested: false,
      effectiveWindowMs: 10_000,
      socketGuardBytes: 128 * 1024,
      burstIntervalMs: 2,
    });

    // Target 0 ms guarantees minimum 400 ms window
    expect(calculateCatchupFlowProfile(0, 1.0, 0)).toEqual({
      congested: false,
      effectiveWindowMs: 400,
      socketGuardBytes: 128 * 1024,
      burstIntervalMs: 2,
    });

    // Congested by drainRate < 0.85
    const lowRate = calculateCatchupFlowProfile(10_000, 0.5, 0);
    expect(lowRate.congested).toBe(true);
    expect(lowRate.effectiveWindowMs).toBe(5_000);
    expect(lowRate.socketGuardBytes).toBeGreaterThanOrEqual(32 * 1024);
    expect(lowRate.socketGuardBytes).toBeLessThanOrEqual(64 * 1024);
    expect(lowRate.burstIntervalMs).toBe(10);

    // Congested by consecutiveStalls >= 3
    const stalled = calculateCatchupFlowProfile(10_000, 1.0, 3);
    expect(stalled.congested).toBe(true);
    expect(stalled.effectiveWindowMs).toBe(10_000);
    expect(stalled.socketGuardBytes).toBe(32 * 1024);
    expect(stalled.burstIntervalMs).toBe(10);
  });

  it("Spec 03 AC-09/AC-10: calculates Buffer-Hold occupancy from server remaining buffer S (10s fixed cap, independent of local L) and 85% byte safety net, and resumes only when fully played (<=250ms)", () => {
    const maxBytes = 48 * 1024 * 1024;
    expect(BUFFER_HOLD_CONSTANTS.maxServerBufferSeconds).toBe(10);
    expect(BUFFER_HOLD_CONSTANTS.triggerOccupancyRatio).toBe(1.0);
    expect(BUFFER_HOLD_CONSTANTS.triggerByteRatio).toBe(0.85);
    expect(BUFFER_HOLD_CONSTANTS.resumeRemainingMs).toBe(250);

    // Unreceived confirmed PTS or empty buffer always returns 0 regardless of buffered bytes.
    expect(
      calculateBufferHoldOccupancy({
        latestGeneratedPtsUs: 55_000_000n,
        primaryConfirmedPtsUs: null,
        clientBufferedMs: 0,
        unconsumedBytes: maxBytes,
        maxBytes,
      }),
    ).toBe(0);
    expect(
      calculateBufferHoldOccupancy({
        latestGeneratedPtsUs: null,
        primaryConfirmedPtsUs: 1_000_000n,
        clientBufferedMs: 0,
        unconsumedBytes: 10_000,
        maxBytes,
      }),
    ).toBe(0);

    // Local L = 30s, total = 39s -> server remaining S = 9s < 10s -> does NOT trigger (< 1.0).
    expect(
      calculateBufferHoldOccupancy({
        latestGeneratedPtsUs: 40_000_000n,
        primaryConfirmedPtsUs: 1_000_000n,
        clientBufferedMs: 30_000,
        unconsumedBytes: 1_024,
        maxBytes,
      }),
    ).toBeCloseTo(0.9, 5);

    // Local L = 30s, total = 40s -> server remaining S = 10s -> triggers (>= 1.0).
    expect(
      calculateBufferHoldOccupancy({
        latestGeneratedPtsUs: 41_000_000n,
        primaryConfirmedPtsUs: 1_000_000n,
        clientBufferedMs: 30_000,
        unconsumedBytes: 1_024,
        maxBytes,
      }),
    ).toBeCloseTo(1.0, 5);

    // Local L = 0, total = 10s -> server remaining S = 10s -> triggers (>= 1.0).
    expect(
      calculateBufferHoldOccupancy({
        latestGeneratedPtsUs: 11_000_000n,
        primaryConfirmedPtsUs: 1_000_000n,
        clientBufferedMs: 0,
        unconsumedBytes: 1_024,
        maxBytes,
      }),
    ).toBeCloseTo(1.0, 5);

    // Byte safety net: >= 85% of 48 MiB triggers (>= 1.0) even when S < 10s.
    expect(
      calculateBufferHoldOccupancy({
        latestGeneratedPtsUs: 6_000_000n,
        primaryConfirmedPtsUs: 1_000_000n,
        clientBufferedMs: 0,
        unconsumedBytes: Math.ceil(maxBytes * 0.85),
        maxBytes,
      }),
    ).toBeGreaterThanOrEqual(1.0);

    // Confirmed PTS >= latest generated PTS clamps time ratio to 0 and guards zero/NaN caps.
    expect(
      calculateBufferHoldOccupancy({
        latestGeneratedPtsUs: 5_000_000n,
        primaryConfirmedPtsUs: 6_000_000n,
        clientBufferedMs: 0,
        unconsumedBytes: Number.NaN,
        maxBytes,
      }),
    ).toBe(0);
    expect(
      calculateBufferHoldOccupancy({
        latestGeneratedPtsUs: 10_000_000n,
        primaryConfirmedPtsUs: 1_000_000n,
        clientBufferedMs: 0,
        unconsumedBytes: 1_000,
        maxServerBufferSeconds: 0,
        maxBytes: 0,
      }),
    ).toBe(0);

    // Resume gate: requires catchupQueueDrained && totalRemainingMs <= 250 && clientBufferedMs <= 250.
    expect(
      shouldResumeFromBufferHold({
        latestGeneratedPtsUs: 41_000_000n,
        primaryConfirmedPtsUs: 40_900_000n,
        clientBufferedMs: 100,
        catchupQueueDrained: false,
      }),
    ).toBe(false);
    expect(
      shouldResumeFromBufferHold({
        latestGeneratedPtsUs: 41_000_000n,
        primaryConfirmedPtsUs: 39_000_000n,
        clientBufferedMs: 2_000,
        catchupQueueDrained: true,
      }),
    ).toBe(false);
    expect(
      shouldResumeFromBufferHold({
        latestGeneratedPtsUs: 41_000_000n,
        primaryConfirmedPtsUs: 40_800_000n,
        clientBufferedMs: 400,
        catchupQueueDrained: true,
      }),
    ).toBe(false);
    expect(
      shouldResumeFromBufferHold({
        latestGeneratedPtsUs: 41_000_000n,
        primaryConfirmedPtsUs: 40_800_000n,
        clientBufferedMs: 200,
        catchupQueueDrained: true,
      }),
    ).toBe(true);
  });

  it("Spec 03 AC-05: computes serverRemainingBufferMs accounting for max(clientVideoBufferedMs, clientAudioBufferedMs)", () => {
    expect(calculateServerRemainingBufferMs(2_000, 400, 900)).toBe(1_100);
    expect(calculateServerRemainingBufferMs(2_000, 1_200, 500)).toBe(800);
    expect(calculateServerRemainingBufferMs(500, 300, 800)).toBe(0);
  });

  it("Spec 10 AC-02/04: computes auto-sleep delay with 15,000 ms floor and null when autoSleepMinutes <= 0", () => {
    expect(calculateAutoSleepDelayMs(0)).toBeNull();
    expect(calculateAutoSleepDelayMs(-1)).toBeNull();
    expect(calculateAutoSleepDelayMs(0.1)).toBe(15_000);
    expect(calculateAutoSleepDelayMs(3)).toBe(180_000);
  });
});

describe("shared/geometry (Spec 03 AC-19 再開アンカー基準フローゲート純関数)", () => {
  const v = (ptsUs: number, keyframe = false): CatchupQueueEntryMeta => ({
    mediaType: "video",
    isKeyframe: keyframe,
    ptsUs: BigInt(Math.round(ptsUs)),
  });
  const a = (ptsUs: number): CatchupQueueEntryMeta => ({
    mediaType: "audio",
    isKeyframe: false,
    ptsUs: BigInt(Math.round(ptsUs)),
  });
  const sec = (s: number): bigint => v(s * 1_000_000).ptsUs;

  it("Spec 03 AC-19: calculateCatchupMaxBacklogMs は max(2×target, 30_000) を返す", () => {
    expect(calculateCatchupMaxBacklogMs(0)).toBe(30_000);
    expect(calculateCatchupMaxBacklogMs(10_000)).toBe(30_000);
    expect(calculateCatchupMaxBacklogMs(20_000)).toBe(40_000);
    expect(calculateCatchupMaxBacklogMs(30_000)).toBe(60_000);
  });

  it("Spec 03 AC-19: calculateCatchupBacklogTrimCount は 30 秒境界で 0、超過時は GOP 単位で先頭キーフレームまで間引く", () => {
    const build = (lastSec: number): CatchupQueueEntryMeta[] => {
      const entries: CatchupQueueEntryMeta[] = [];
      for (let s = 1; s <= lastSec; s += 1) {
        entries.push(v(s * 1_000_000, s % 5 === 1));
      }
      return entries;
    };
    expect(calculateCatchupBacklogTrimCount(build(30), 10_000)).toBe(0);
    // 44 秒 backlog: 1s 起点 → 6s → 11s → 16s で 29 秒 ≤ 30 秒に収まる。
    const fortyFour = build(45);
    const drop = calculateCatchupBacklogTrimCount(fortyFour, 10_000);
    expect(fortyFour[drop]?.ptsUs).toBe(sec(16));
    // 先頭が部分 GOP（音声のみ）の場合は最初のキーフレームまでを一括で捨てる。
    const withLeadAudio = [
      a(1_000_000),
      a(2_000_000),
      v(3_000_000, true),
      ...build(45).filter((e) => e.ptsUs >= sec(4)),
    ];
    const drop2 = calculateCatchupBacklogTrimCount(withLeadAudio, 10_000);
    expect(withLeadAudio[drop2]?.isKeyframe ?? false).toBe(true);
    // 単一巨大 GOP（キーフレーム 1 本のみ）はフレーム上限超過時のみ 1 件ずつ前進する。
    const singleGop: CatchupQueueEntryMeta[] = [v(0, true)];
    for (let i = 1; i <= CATCHUP_FLOW_CONSTANTS.maxQueueFrames + 5; i += 1) {
      singleGop.push(v(i * 1_000, false));
    }
    const drop3 = calculateCatchupBacklogTrimCount(singleGop, 10_000);
    expect(drop3).toBeGreaterThanOrEqual(1);
    expect(drop3).toBeLessThanOrEqual(6);
  });

  it("Spec 03 AC-19: resolveCatchupFlowAnchorPtsUs は confirmed と resume anchor の最大値を基準点とし、null 側は他方へ合流する", () => {
    expect(resolveCatchupFlowAnchorPtsUs(sec(10), sec(16))).toBe(sec(16));
    expect(resolveCatchupFlowAnchorPtsUs(sec(20), sec(16))).toBe(sec(20));
    expect(resolveCatchupFlowAnchorPtsUs(null, sec(16))).toBe(sec(16));
    expect(resolveCatchupFlowAnchorPtsUs(sec(10), null)).toBe(sec(10));
    expect(resolveCatchupFlowAnchorPtsUs(null, null)).toBeNull();
  });

  it("Spec 03 AC-19: evaluateCatchupFlowGate は基準点からの先行が実効ウィンドウ以内を通し、滞留未知でも上限を適用し、アンカー未知は素通しする", () => {
    const gate = (
      entryPtsUs: bigint,
      anchorPtsUs: bigint | null,
      bufferedMs: number | null,
      windowMs: number,
    ): boolean =>
      evaluateCatchupFlowGate({
        entryPtsUs,
        anchorPtsUs,
        clientBufferedMs: bufferedMs,
        effectiveWindowMs: windowMs,
      });
    expect(gate(sec(26), sec(16), null, 10_000)).toBe(true);
    expect(gate(v(26_500_000).ptsUs, sec(16), null, 10_000)).toBe(false);
    expect(gate(sec(5), sec(16), null, 10_000)).toBe(true);
    expect(gate(sec(17), sec(16), 12_000, 10_000)).toBe(false);
    expect(gate(sec(17), sec(16), -50, 10_000)).toBe(true);
    expect(gate(sec(999), null, null, 10_000)).toBe(true);
  });
});

describe("shared/geometry (Spec 04 AC-23 クライアント蓄積破棄窓と供給窓の分離純関数)", () => {
  it("Spec 04 AC-23: calculateClientAccumulateMaxDepthMs は目標バッファ深度 + 蓄積ヘッドルーム（GOP 2 本分 4,000 ms）を返し、target=0 でも供給窓下限を上回る", () => {
    // サポート FPS の GOP は最大でも 60fps×1s 相当の 1 秒（GOP_FRAMES=60）。ヘッドルームは常に 2 GOP 以上。
    expect(CATCHUP_FLOW_CONSTANTS.clientAccumulateHeadroomMs).toBe(4_000);
    expect(calculateClientAccumulateMaxDepthMs(10_000)).toBe(14_000);
    expect(calculateClientAccumulateMaxDepthMs(30_000)).toBe(34_000);
    expect(calculateClientAccumulateMaxDepthMs(0)).toBe(
      CATCHUP_FLOW_CONSTANTS.clientAccumulateHeadroomMs,
    );
    expect(calculateClientAccumulateMaxDepthMs(Number.NaN)).toBe(
      CATCHUP_FLOW_CONSTANTS.clientAccumulateHeadroomMs,
    );
  });

  it("Spec 04 AC-23: 破棄窓は任意の target・排水レート・stall 組合せで実効ウィンドウ（供給窓）より厳密に大きい", () => {
    for (const target of [0, 400, 6_000, 10_000, 30_000]) {
      for (const rate of [0, 0.5, 0.85, 1, 20]) {
        for (const stalls of [0, 3]) {
          const profile = calculateCatchupFlowProfile(target, rate, stalls);
          expect(calculateClientAccumulateMaxDepthMs(target)).toBeGreaterThan(
            profile.effectiveWindowMs,
          );
        }
      }
    }
  });
});

describe("Spec 03 AC-27 calculateLiveLagMigrationThresholdMs 境界値", () => {
  it("Spec 03 AC-27: targetBufferMs > 0 では min(上限, max(下限, round(targetBufferMs × 比例))) を返し、targetBufferMs <= 0 では null", () => {
    expect(calculateLiveLagMigrationThresholdMs(10_000)).toBe(2_000);
    expect(calculateLiveLagMigrationThresholdMs(2_500)).toBe(2_000);
    expect(calculateLiveLagMigrationThresholdMs(2_000)).toBe(1_600);
    expect(calculateLiveLagMigrationThresholdMs(1_000)).toBe(800);
    expect(calculateLiveLagMigrationThresholdMs(100)).toBe(800);
    expect(calculateLiveLagMigrationThresholdMs(0)).toBeNull();
    expect(calculateLiveLagMigrationThresholdMs(-1_000)).toBeNull();
  });

  it("Spec 03 AC-27: BUFFER_HOLD 発動時間（サーバー残量上限 maxServerBufferSeconds）未満を構造保証する", () => {
    // maxServerBufferSeconds=2 → hold 発動時間 2,000 ms。閾値は hold 発動時間より厳密に未満（1,999 ms）へ縮む。
    expect(calculateLiveLagMigrationThresholdMs(10_000, 2)).toBe(1_999);
    // 既定サーバー保持上限（10 秒）では hold 発動時間 10,000 ms が制約にならない。
    expect(
      calculateLiveLagMigrationThresholdMs(10_000, BUFFER_HOLD_CONSTANTS.maxServerBufferSeconds),
    ).toBe(2_000);
  });
});

describe("Spec 04 AC-40 calculateEffectiveVideoBufferedMs 単一正典", () => {
  it("Spec 04 AC-40: デコード後スロット深度とデコード前圧縮深度を非負クランプで合算する", () => {
    expect(calculateEffectiveVideoBufferedMs(300, 200)).toBe(500);
    expect(calculateEffectiveVideoBufferedMs(-50, 100)).toBe(100);
    expect(calculateEffectiveVideoBufferedMs(100, -20)).toBe(100);
    expect(calculateEffectiveVideoBufferedMs(0, 0)).toBe(0);
    expect(calculateEffectiveVideoBufferedMs(Number.NaN, 100)).toBe(100);
  });
});
