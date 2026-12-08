import {
  calculateVideoFeedDepthLimit,
  LIVE_FLOW_CONSTANTS,
  VIDEO_FEED_DEPTH_CONSTANTS,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";

describe("Spec 04 AC-21 総投入深度上限の単一正典（coverage 式）", () => {
  it("30fps では再アンカー帯域を coverage する 91 枚を返す（ceil(3,500×30/1,000) − 16 + 2）", () => {
    expect(calculateVideoFeedDepthLimit(30)).toBe(91);
  });

  it("60fps では再アンカー帯域を coverage する 196 枚を返す（ceil(3,500×60/1,000) − 16 + 2）", () => {
    expect(calculateVideoFeedDepthLimit(60)).toBe(196);
  });

  it("サポート下限 24fps では 70 枚を返し、coverage 式が旧 fps/3 式に優先する", () => {
    expect(calculateVideoFeedDepthLimit(24)).toBe(70);
  });

  it("coverage が旧式を下回る低 FPS では旧式の下限 14 が維持される", () => {
    expect(calculateVideoFeedDepthLimit(6)).toBe(14);
  });

  it("整合クランプ上限は 240 枚（サポート FPS 範囲外の整合性上限）", () => {
    expect(calculateVideoFeedDepthLimit(200)).toBe(240);
  });

  it("非有限・非正の FPS は下限 14 を返す", () => {
    expect(calculateVideoFeedDepthLimit(0)).toBe(14);
    expect(calculateVideoFeedDepthLimit(-5)).toBe(14);
    expect(calculateVideoFeedDepthLimit(Number.NaN)).toBe(14);
  });

  it("総保持幅不変条件: (limitFrames + renderSlotMaxFrames) × フレーム間隔 ≥ liveRetainCoverageMs がサポート FPS で成立する", () => {
    for (const fps of [24, 30, 48, 60]) {
      const limit = calculateVideoFeedDepthLimit(fps);
      expect(limit + LIVE_FLOW_CONSTANTS.renderSlotMaxFrames).toBeGreaterThanOrEqual(
        (VIDEO_FEED_DEPTH_CONSTANTS.liveRetainCoverageMs * fps) / 1_000,
      );
    }
  });

  it("デコーダエラー回復遅延は仕様 04 §2.1 の 150 ms が単一正典", () => {
    expect(VIDEO_FEED_DEPTH_CONSTANTS.errorRecoveryDelayMs).toBe(150);
  });
});
