import { calculateVideoFeedDepthLimit, VIDEO_FEED_DEPTH_CONSTANTS } from "@tesroid/shared";
import { describe, expect, it } from "vitest";

describe("仕様 04 AC-21 総投入深度上限の単一正典", () => {
  it("30fps では下限 14 へクランプする（round(30/3)=10 → 14）", () => {
    expect(calculateVideoFeedDepthLimit(30)).toBe(14);
  });

  it("60fps では round(60/3)=20 を返す", () => {
    expect(calculateVideoFeedDepthLimit(60)).toBe(20);
  });

  it("上限を超える FPS は 24 へクランプする", () => {
    expect(calculateVideoFeedDepthLimit(75)).toBe(24);
    expect(calculateVideoFeedDepthLimit(120)).toBe(24);
  });

  it("非有限・非正の FPS は下限 14 を返す", () => {
    expect(calculateVideoFeedDepthLimit(0)).toBe(14);
    expect(calculateVideoFeedDepthLimit(-5)).toBe(14);
    expect(calculateVideoFeedDepthLimit(Number.NaN)).toBe(14);
  });

  it("デコーダエラー回復遅延は仕様 04 §2.1 の 150 ms が単一正典", () => {
    expect(VIDEO_FEED_DEPTH_CONSTANTS.errorRecoveryDelayMs).toBe(150);
  });
});
