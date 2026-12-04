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
    // 瞬時に目标へ飛ばず、1 フレーム分の上限分だけしか上昇しない。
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
