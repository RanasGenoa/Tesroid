import { describe, expect, it } from "vitest";
import {
  JITTER_STALL_CONSTANTS as C,
  JitterStallEstimator,
} from "../src/media/jitter-stall-estimator.js";

describe("仕様 04 §2.3 ジッタ・停滞推定の純粋境界（JitterStallEstimator）", () => {
  it("仕様 04 §2.3: 区間閾値超の到着で停滞クッションが発動し、空キュー通知でバッファリング、次の停滞で段階上昇する", () => {
    const est = new JitterStallEstimator();
    est.recordArrival(0, false);
    est.recordArrival(200, false); // 200 ms ≥ stallIntervalThresholdMs かつ音声非稼働 → 発動
    expect(est.getState()).toEqual({
      adaptiveDelayMs: 0,
      stallCushionMs: C.stallCushionMinMs,
      isBuffering: false,
    });

    est.notifyVideoQueueEmpty(210, false);
    expect(est.getState().isBuffering).toBe(true);

    est.recordArrival(400, false); // 2回目の停滞で step だけ上昇（上限までは段階上昇）
    expect(est.getState().stallCushionMs).toBe(C.stallCushionMinMs + C.stallCushionStepMs);
  });

  it("仕様 04 §2.3: ジッタ散布が閾値超で適応遅延を発動させるが、上昇は 1 フレーム上限に制限される", () => {
    const est = new JitterStallEstimator();
    est.recordArrival(0, true);
    est.recordArrival(33, true);
    est.recordArrival(66, true);
    est.recordArrival(99, true);
    est.recordArrival(250, true); // サンプル [33,33,33,151] → p95-p50 = 118 ms ≥ 閾値

    const targetMs = Math.min(C.adaptiveDelayMaxMs, Math.max(C.adaptiveDelayMinMs, 151 - 33));
    expect(targetMs).toBeGreaterThan(C.adaptiveRiseMaxMsPerFrame);
    // 瞬時に目標へ飛ばず、1 フレーム分の上限分だけしか上昇しない。
    expect(est.getState().adaptiveDelayMs).toBe(C.adaptiveRiseMaxMsPerFrame);
    expect(est.getState().adaptiveDelayMs).toBeLessThan(targetMs);
  });

  it("仕様 04 §2.3: 静穏到着の継続でバッファリングを解除し、静穏フレーム数到達後にクッションを減衰させる", () => {
    const est = new JitterStallEstimator();
    est.recordArrival(0, false);
    // ドロップアウト窓超の区間でクッションを発動させる（ジッタサンプルへ計上せず減衰側のみ検証）。
    est.recordArrival(1200, false);
    expect(est.getState().stallCushionMs).toBe(C.stallCushionMinMs);
    est.notifyVideoQueueEmpty(1210, false);
    expect(est.getState().isBuffering).toBe(true);

    const quietIntervalMs = 10;
    const quietFrames = C.stallQuietFramesForDecay + 2;
    let t = 1210;
    for (let frame = 0; frame < quietFrames; frame += 1) {
      t += quietIntervalMs;
      est.recordArrival(t, true);
    }

    // streak が閾値へ到達したフレーム（streak=threshold..quietFrames）でのみ減衰が進む。
    const decayedFrames = quietFrames - C.stallQuietFramesForDecay + 1;
    const expectedCushionMs =
      C.stallCushionMinMs - decayedFrames * ((C.adaptiveDecayMsPerSec * quietIntervalMs) / 1_000);
    expect(est.getState()).toEqual({
      adaptiveDelayMs: 0,
      stallCushionMs: expect.closeTo(expectedCushionMs, 6),
      isBuffering: false,
    });
  });

  it("仕様 04 §2.3: ドロップアウト窓超の区間はジッタサンプルへ計上せず、clearBuffering はクッションを保持ままバッファのみ解除する", () => {
    const est = new JitterStallEstimator();
    est.recordArrival(0, true);
    est.recordArrival(33, true);
    est.recordArrival(66, true);
    est.recordArrival(99, true);
    // 900 ms (> jitterDropoutExcludeMs) の窓超区間はサンプルへ計上せず、続く 33 ms で窓内サンプルは均一のまま。
    est.recordArrival(999, true);
    est.recordArrival(1032, true);
    expect(est.getState().adaptiveDelayMs).toBe(0);

    // stall + buffering を作り、clearBuffering でバッファだけ解除（クッション値は保持）。
    est.recordArrival(2000, false); // 968 ms > dropout 窓（サンプル非計上）かつ音声非稼働 → stall 発動
    expect(est.getState().stallCushionMs).toBe(C.stallCushionMinMs);
    est.notifyVideoQueueEmpty(2010, false);
    expect(est.getState().isBuffering).toBe(true);

    est.clearBuffering();
    expect(est.getState()).toEqual({
      adaptiveDelayMs: 0,
      stallCushionMs: C.stallCushionMinMs,
      isBuffering: false,
    });
  });
});

describe("仕様 04 AC-31 停滞・適応遅延の回復解除", () => {
  it("RTT スパイク回復後、直近サブ窓の健康判定が有界時間で停滞ラッチとキュー枯渇 HOLD を解除する", () => {
    const est = new JitterStallEstimator();
    // 健康な RTT 履歴 20 サンプル（30 ms）。
    for (let i = 0; i < 20; i += 1) {
      est.recordRtt(30);
    }
    // RTT スパイク 4 サンプル（400 ms）→ 履歴窓散布 ≥ 閾値で転送遅延増大と判定される。
    for (let i = 0; i < 4; i += 1) {
      est.recordRtt(400);
    }
    est.recordArrival(0, true);
    est.recordArrival(150, true); // 区間 150 ms ≥ 120 かつ増大判定 → 停滞発動
    expect(est.getState().stallCushionMs).toBe(C.stallCushionMinMs);
    est.notifyVideoQueueEmpty(160, true);
    // 実停滞時の保護: 停滞ラッチ中は静止画ガードを素通りしキュー枯渇がバッファリングになる。
    expect(est.getState().isBuffering).toBe(true);

    // 回復: 健康 RTT と静穏到着を交互に投入する。直近サブ窓に古いスパイクが残る間は
    // ラッチは解除されない（有界ではあるが即時ではない）。
    let t = 160;
    for (let i = 0; i < 4; i += 1) {
      t += 33;
      est.recordArrival(t, true);
      est.recordRtt(30);
    }
    est.notifyVideoQueueEmpty(t + 1, true);
    expect(est.getState().isBuffering).toBe(true);

    // さらに健康サンプル 6 件（スパイク後計 10 ≥ サブ窓 8）で直近サブ窓がすべて健康になる。
    // 解除までのサンプル数は履歴窓全長（60）より短く、有界時間を満たす。
    for (let i = 0; i < 6; i += 1) {
      t += 33;
      est.recordArrival(t, true);
      est.recordRtt(30);
    }
    // 回復後のキュー枯渇は音声 HOLD を誘発しない（静止画ガードが有効）。
    est.notifyVideoQueueEmpty(t + 1, true);
    expect(est.getState().isBuffering).toBe(false);

    // 適応遅延は健康基準へ減衰する（静穏到着の継続で目標 0 へ向けて下がる）。
    const adaptiveBeforeDecay = est.getState().adaptiveDelayMs;
    for (let i = 0; i < 60; i += 1) {
      t += 33;
      est.recordArrival(t, true);
      est.recordRtt(30);
    }
    expect(est.getState().adaptiveDelayMs).toBeLessThan(adaptiveBeforeDecay);
    // 停滞クッションも減衰が始まる（ラッチ解除の観測可能な後続状態）。
    expect(est.getState().stallCushionMs).toBeLessThan(C.stallCushionMinMs);
  });

  it("実停滞時の保護は維持される: 直近 RTT が不健康な間、停滞ラッチとバッファリングは回復追従で解除されない", () => {
    const est = new JitterStallEstimator();
    for (let i = 0; i < 10; i += 1) {
      est.recordRtt(30);
    }
    // 継続スパイクは窓内で変動する形で投入する: 一定値サブ窓は散布 0・基準差 0 で健康判定される。
    // つまり実際の継続停滞を再現するには直近サブ窓内に RTT 変動が残り続ける必要がある。
    const spikeRttMs = (i: number): number => (i % 2 === 0 ? 400 : 520);
    for (let i = 0; i < 12; i += 1) {
      est.recordRtt(spikeRttMs(i));
    }
    est.recordArrival(0, true);
    est.recordArrival(200, true); // 区間 ≥ 120 かつ直近 RTT サブ窓不健康 → 転送遅延増大経路で停滞発動
    expect(est.getState().stallCushionMs).toBe(C.stallCushionMinMs);
    est.notifyVideoQueueEmpty(210, true);
    expect(est.getState().isBuffering).toBe(true);

    // 停滞到着が継続するとクッションは段階上昇し、バッファリングは解除されない。
    let t = 210;
    for (let i = 0; i < 6; i += 1) {
      t += 150;
      est.recordArrival(t, true);
      est.recordRtt(spikeRttMs(i + 12));
    }
    expect(est.getState().stallCushionMs).toBeGreaterThan(C.stallCushionMinMs);
    // 古い hold は 450 ms の満了で解除されるが、停滞が継続する限り次のキュー枯渇で
    // 改めてバッファリングが再発動する（実停滞時の保護維持）。
    est.notifyVideoQueueEmpty(t + 1, true);
    est.notifyVideoQueueEmpty(t + 2, true);
    expect(est.getState().isBuffering).toBe(true);
  });
});
