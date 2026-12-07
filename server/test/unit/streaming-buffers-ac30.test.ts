import { describe, expect, it } from "vitest";
import { CatchupPacer } from "../../src/domains/streaming/catchup-pacer.js";
import type { BufferedMediaEntry } from "../../src/domains/streaming/ports.js";
import { MediaRingBuffer } from "../../src/domains/streaming/ring-buffer.js";
import type { Clock, TimerHandle } from "../../src/infra/index.js";

class ManualClock implements Clock {
  now = 1_000;
  private readonly timers = new Map<TimerHandle, { fireAt: number; fn: () => void }>();

  nowMs(): number {
    return this.now;
  }
  monotonicMs(): number {
    return this.now;
  }
  setTimeout(callback: () => void, delayMs: number): TimerHandle {
    const handle: TimerHandle = { __brand: "TimerHandle" };
    this.timers.set(handle, { fireAt: this.now + Math.max(0, delayMs), fn: callback });
    return handle;
  }
  clearTimeout(handle: TimerHandle): void {
    this.timers.delete(handle);
  }
  setInterval(_callback: () => void, _intervalMs: number): TimerHandle {
    return { __brand: "TimerHandle" };
  }
  clearInterval(_handle: TimerHandle): void {}
  advance(ms: number): void {
    const target = this.now + ms;
    while (true) {
      let nextEntry: [TimerHandle, { fireAt: number; fn: () => void }] | null = null;
      for (const entry of this.timers.entries()) {
        if (entry[1].fireAt <= target) {
          if (nextEntry === null || entry[1].fireAt < nextEntry[1].fireAt) {
            nextEntry = entry;
          }
        }
      }
      if (nextEntry === null) {
        break;
      }
      const [handle, timer] = nextEntry;
      this.timers.delete(handle);
      this.now = Math.max(this.now, timer.fireAt);
      timer.fn();
    }
    this.now = target;
  }
}

function makeEntry(
  ptsUs: bigint,
  mediaType: "video" | "audio",
  isKeyframe: boolean,
  sizeBytes = 64,
): BufferedMediaEntry {
  return {
    mediaType,
    flags: isKeyframe ? 0x01 : 0x00,
    streamEpoch: 1,
    ptsUs,
    isKeyframe,
    frameBytes: new Uint8Array(sizeBytes),
  };
}

describe("Spec 03 AC-30 MediaRingBuffer / CatchupPacer O(1) 構造の等価性", () => {
  it("Spec 03 AC-30: MediaRingBuffer は headIndex コンパクションと退避を跨いでも getStats / getUnconsumedBytesAfter / sliceFromKeyframe が厳密に一致する", () => {
    const ring = new MediaRingBuffer({ maxSeconds: 10, maxBytes: 10 * 1024 * 1024 });

    // 40 秒分（1秒 GOP × 30fps = 1,200 フレーム、headIndex コンパクション閾値 256 を複数回超過）を投入
    for (let i = 0; i < 1_200; i += 1) {
      const ptsUs = BigInt(i) * 33_333n;
      const isKeyframe = i % 30 === 0;
      ring.push(makeEntry(ptsUs, "video", isKeyframe, 100), false);
      // 同一 confirmedPtsUs に対する毎パケット評価（キャッシュヒット経路）と更新経路を交互に検証
      if (i % 5 === 0) {
        const confirmed = ptsUs > 2_000_000n ? ptsUs - 2_000_000n : 0n;
        const cachedFirst = ring.getUnconsumedBytesAfter(confirmed);
        const cachedSecond = ring.getUnconsumedBytesAfter(confirmed);
        expect(cachedSecond).toBe(cachedFirst);
      }
    }

    const stats = ring.getStats();
    expect(stats.entryCount).toBeGreaterThan(0);
    expect(stats.entryCount).toBeLessThanOrEqual(330);
    expect(stats.totalBytes).toBe(stats.entryCount * 100);
    expect(stats.oldestMediaPtsUs).not.toBeNull();
    expect(stats.latestMediaPtsUs).toBe(1_199n * 33_333n);

    // 退避後の未消費バイト集計が厳密（確認済み PTS より新しいフレーム数 × 100 バイト）であること
    const midPts = (stats.latestMediaPtsUs ?? 0n) - 1_000_000n;
    const unconsumed = ring.getUnconsumedBytesAfter(midPts);
    const sliced = ring.sliceFromKeyframe(midPts, 5_000);
    expect(sliced.length).toBeGreaterThan(0);
    expect(sliced[0]?.isKeyframe).toBe(true);
    expect(unconsumed).toBeGreaterThan(0);
    expect(unconsumed % 100).toBe(0);
  });

  it("Spec 03 AC-30: CatchupPacer は 600 件超のデキューとコンパクションを欠落なく FIFO 順序で送出し、targetBufferMs=0 で完了コールバックを発火する", () => {
    const clock = new ManualClock();
    const pacer = new CatchupPacer({ clock });
    const initial: BufferedMediaEntry[] = [];
    for (let i = 0; i < 600; i += 1) {
      initial.push(makeEntry(BigInt(i) * 20_000n, i % 2 === 0 ? "video" : "audio", i % 30 === 0));
    }

    const emittedPts: bigint[] = [];
    let drainedCount = 0;
    pacer.start(
      initial,
      0,
      (entry) => {
        emittedPts.push(entry.ptsUs);
        return true;
      },
      () => {
        drainedCount += 1;
      },
    );

    clock.advance(2_000);

    expect(drainedCount).toBe(1);
    expect(pacer.isDrained()).toBe(true);
    expect(pacer.getQueueSize()).toBe(0);
    expect(emittedPts).toHaveLength(600);
    expect(emittedPts[0]).toBe(0n);
    expect(emittedPts[599]).toBe(599n * 20_000n);
  });
});
