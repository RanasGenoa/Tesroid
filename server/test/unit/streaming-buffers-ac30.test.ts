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
  it("Spec 03 AC-30: MediaRingBuffer は映像・音声混在と headIndex コンパクション／退避を跨いでも getStats / getUnconsumedBytesAfter がリファレンス集計と 1 バイト単位で完全一致する", () => {
    const ring = new MediaRingBuffer({ maxSeconds: 10, maxBytes: 10 * 1024 * 1024 });

    // 映像（30fps・100B）と音声（20ms 相当・43B）をインターリーブしながら 30 秒分投入
    for (let i = 0; i < 900; i += 1) {
      const videoPtsUs = BigInt(i) * 33_333n;
      ring.push(makeEntry(videoPtsUs, "video", i % 30 === 0, 100), false);
      // 音声は映像より 10ms ずらして投入し、PTS インターリーブ境界でもキャッシュが崩れないことを検証
      const audioPtsUs = videoPtsUs + 10_000n;
      ring.push(makeEntry(audioPtsUs, "audio", false, 43), false);

      if (i % 15 === 0 && videoPtsUs > 2_000_000n) {
        const confirmed = videoPtsUs - 2_000_000n;
        const firstRead = ring.getUnconsumedBytesAfter(confirmed);
        const cachedRead = ring.getUnconsumedBytesAfter(confirmed);
        expect(cachedRead).toBe(firstRead);
      }
    }

    const stats = ring.getStats();
    expect(stats.entryCount).toBeGreaterThan(0);
    expect(stats.oldestMediaPtsUs).not.toBeNull();
    expect(stats.latestMediaPtsUs).toBe(899n * 33_333n + 10_000n);

    // リング内に残っている全フレームを最古キーフレーム起点で取り出し、愚直集計と 1 バイト単位で突き合わせる
    const allRemaining = ring.sliceFromKeyframe(0n, 60_000);
    expect(allRemaining.length).toBeGreaterThan(0);
    expect(allRemaining[0]?.isKeyframe).toBe(true);

    for (const offsetUs of [0n, 1_000_000n, 3_500_000n, 7_000_000n]) {
      const confirmed = (stats.latestMediaPtsUs ?? 0n) - offsetUs;
      const expectedBytes = allRemaining
        .filter((e) => e.ptsUs > confirmed)
        .reduce((sum, e) => sum + e.frameBytes.byteLength, 0);
      // 初回（再集計経路）と 2 回目（O(1) キャッシュ経路）がともにリファレンスと完全一致すること
      expect(ring.getUnconsumedBytesAfter(confirmed)).toBe(expectedBytes);
      expect(ring.getUnconsumedBytesAfter(confirmed)).toBe(expectedBytes);
    }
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

  it("Spec 03 AC-30: CatchupPacer は途中送出で headIndex > 0 の状態から超過バックログが追加されても GOP 単位で間引き、flowAnchorPtsUs を新先頭へ前進させる", () => {
    const clock = new ManualClock();
    const pacer = new CatchupPacer({ clock });

    // 初期 10 秒分（1秒 GOP × 10fps = 100 フレーム）で開始し、最初の 40 フレームだけ送出して headIndex > 0 を作る
    const initial: BufferedMediaEntry[] = [];
    for (let i = 0; i < 100; i += 1) {
      initial.push(makeEntry(BigInt(i) * 100_000n, "video", i % 10 === 0));
    }

    let allowEmit = true;
    let pausedOnce = false;
    const emitted: bigint[] = [];
    pacer.start(
      initial,
      10_000,
      (entry) => {
        if (!allowEmit) {
          return false;
        }
        emitted.push(entry.ptsUs);
        if (!pausedOnce && emitted.length >= 40) {
          pausedOnce = true;
          allowEmit = false;
        }
        return true;
      },
      () => {},
    );
    clock.advance(20);
    expect(emitted).toHaveLength(40);
    const anchorBeforeTrim = pacer.getFlowAnchorPtsUs();
    expect(anchorBeforeTrim).toBe(0n);

    // 送出停止中のままさらに 35 秒分（計 41 秒分 > 上限 30 秒）を追加投入し headIndex > 0 での trim を発火させる
    for (let i = 100; i < 450; i += 1) {
      pacer.enqueue(makeEntry(BigInt(i) * 100_000n, "video", i % 10 === 0));
    }

    const anchorAfterTrim = pacer.getFlowAnchorPtsUs();
    expect(anchorAfterTrim).not.toBeNull();
    expect(anchorAfterTrim !== null && anchorAfterTrim > 4_000_000n).toBe(true);
    // 間引き後の残余は 30 秒（300 フレーム）以内に収まり、送出再開で厳密単調増加に全件完走する
    expect(pacer.getQueueSize()).toBeLessThanOrEqual(301);

    allowEmit = true;
    const resumed: bigint[] = [];
    const countBeforeResume = emitted.length;
    clock.advance(5_000);
    for (let i = countBeforeResume; i < emitted.length; i += 1) {
      const pts = emitted[i];
      if (pts !== undefined) {
        resumed.push(pts);
      }
    }
    expect(resumed.length).toBeGreaterThan(0);
    expect(resumed[0]).toBe(anchorAfterTrim);
    expect(resumed[resumed.length - 1]).toBe(449n * 100_000n);
    for (let i = 1; i < resumed.length; i += 1) {
      const prev = resumed[i - 1];
      const curr = resumed[i];
      expect(prev !== undefined && curr !== undefined && curr > prev).toBe(true);
    }
  });
});
