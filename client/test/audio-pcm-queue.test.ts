// audio-pcm-queue.ts（純粋境界）の単体テスト。Web Audio 実行シェルを挟まず、
// 数値入力のみのキュー破棄・候補収集契約を直接検証する（vi.mock/vi.spyOn 不使用）。

import { describe, expect, it } from "vitest";
import { AudioPcmQueue, type QueuedPcmChunk } from "../src/media/audio-pcm-queue.js";

function chunk(startPtsUs: number, durationUs: number): QueuedPcmChunk {
  const samples = Math.round((durationUs / 1_000_000) * 48);
  return {
    ptsUs: startPtsUs,
    durationUs,
    left: new Float32Array(samples),
    right: new Float32Array(samples),
  };
}

function buildQueue(ranges: ReadonlyArray<readonly [number, number]>): AudioPcmQueue {
  const queue = new AudioPcmQueue();
  for (const [ptsUs, durationUs] of ranges) {
    queue.push(chunk(ptsUs, durationUs));
  }
  return queue;
}

describe("AudioPcmQueue 純粋境界: dropChunksEndingBefore（仕様 04 AC-22 live-jump flush 相当）", () => {
  it("終端が目標より完全に古いチャンクのみ破棄し、目標を跨ぐ断片は保持する", () => {
    const queue = buildQueue([
      [0, 1_000_000],
      [1_000_000, 1_000_000],
      [2_000_000, 1_000_000],
    ]);
    expect(queue.dropChunksEndingBefore(2_500_000)).toBe(2);
    expect(queue.size()).toBe(1);
    expect(queue.peekHead()?.ptsUs).toBe(2_000_000);
    expect(queue.totalDurationUs()).toBe(1_000_000);
  });

  it("目標が全チャンクより古い・空キューでは破棄 0 で不変", () => {
    const queue = buildQueue([[0, 1_000_000]]);
    expect(queue.dropChunksEndingBefore(0)).toBe(0);
    expect(new AudioPcmQueue().dropChunksEndingBefore(5_000_000)).toBe(0);
  });
});

describe("AudioPcmQueue 純粋境界: hasCoverageReaching（仕様 04 AC-04 バックログ実在ガード）", () => {
  it("最新断片の終端が目標に届く場合のみ true", () => {
    const queue = buildQueue([[0, 1_000_000]]);
    expect(queue.hasCoverageReaching(1_000_000)).toBe(true);
    expect(queue.hasCoverageReaching(1_000_001)).toBe(false);
    expect(new AudioPcmQueue().hasCoverageReaching(0)).toBe(false);
  });
});

describe("AudioPcmQueue 純粋境界: dropStaleUpTo（仕様 04 AC-14 stale 一括破棄）", () => {
  it("再生地点から 1.5 s 以内のジッタでは絶対に破棄しない", () => {
    const queue = buildQueue([[0, 1_000_000]]);
    expect(queue.dropStaleUpTo(1_400_000)).toBe(0);
    expect(queue.size()).toBe(1);
  });

  it("1.5 s 超遅れが存在する場合のみ、再生地点+60 ms まで一括で破棄する", () => {
    const queue = buildQueue([
      [0, 500_000],
      [500_000, 500_000],
      [1_000_000, 500_000],
      [1_500_000, 500_000],
      [2_500_000, 500_000],
    ]);
    // playback=2_600_000 → stale 境界 1_100_000 超遅れが存在 → resync target 2_060_000 まで破棄。
    expect(queue.dropStaleUpTo(2_600_000)).toBe(4);
    expect(queue.size()).toBe(1);
    expect(queue.peekHead()?.ptsUs).toBe(2_500_000);
    expect(queue.totalDurationUs()).toBe(500_000);
  });
});

describe("AudioPcmQueue 純粋境界: pruneBacklogKeepingCushion（仕様 04 §2.2 / AC-30 復帰剪定）", () => {
  it("retainMs クッションを保ち、ライブ端復帰基準点より古い過去バックログのみを破棄する", () => {
    const queue = buildQueue([
      [0, 1_000_000],
      [1_000_000, 1_000_000],
      [2_000_000, 1_000_000],
      [3_000_000, 1_000_000],
    ]);
    // 復帰基準点=2_500_000: head(pts<2.5M)のみ剪定候補、末尾は retainMs=1s クッションとして保持。
    const dropped = queue.pruneBacklogKeepingCushion(1_000, 2_500_000);
    expect(dropped).toBe(3);
    expect(queue.size()).toBe(1);
    expect(queue.totalDurationUs()).toBe(1_000_000);
  });

  it("基準点=null（基準点未知）でもクッション下限は割らない", () => {
    const queue = buildQueue([
      [0, 1_000_000],
      [1_000_000, 1_000_000],
    ]);
    // 剪定は進むが、残り 1 断分（retainMs 相当）を下回らない所で停止する。
    expect(queue.pruneBacklogKeepingCushion(1_000, null)).toBe(1);
    expect(queue.size()).toBe(1);
    expect(queue.totalDurationUs()).toBe(1_000_000);
  });

  it("ライブ端復帰基準点（キュー終端）では基準点より古いバックログをクッション分まで破棄し終端断片は保持する", () => {
    const queue = buildQueue([
      [0, 20_000],
      [20_000, 20_000],
      [40_000, 20_000],
      [60_000, 20_000],
      [80_000, 20_000],
      [100_000, 20_000],
    ]);
    // 基準点 = tailPtsUs()（ライブ端 100 ms）。クッション 80 ms 分まで先頭から破棄する。
    const dropped = queue.pruneBacklogKeepingCushion(80, queue.tailPtsUs());
    expect(dropped).toBe(2);
    expect(queue.peekHead()?.ptsUs).toBe(40_000);
    // 終端断片（供給リード）は保持される。
    expect(queue.tailPtsUs()).toBe(100_000);
  });

  it("tailPtsUs は最新断片の開始 PTS を返し、空キューでは null", () => {
    const queue = buildQueue([
      [0, 1_000_000],
      [2_000_000, 1_000_000],
    ]);
    expect(queue.tailPtsUs()).toBe(2_000_000);
    expect(new AudioPcmQueue().tailPtsUs()).toBeNull();
  });
});

describe("AudioPcmQueue 純粋境界: collectScheduleCandidates / trimOverCap（仕様 04 AC-14 先読み窓・上限会計）", () => {
  it("仮想カーソルが maxAheadSec に達する候補のみ pop し、duration 会計を減算する", () => {
    const queue = buildQueue([
      [0, 250_000],
      [250_000, 250_000],
      [500_000, 250_000],
    ]);
    // 0.25 s は二進浮動小数で正確。カーソル 0.5 s 到達時点で停止する境界を確定検証する。
    const candidates = queue.collectScheduleCandidates(10, 10, 0.5, null);
    expect(candidates.map((c) => c.ptsUs)).toEqual([0, 250_000]);
    expect(queue.size()).toBe(1);
    expect(queue.totalDurationUs()).toBe(250_000);
  });

  it("映像進行より videoLeadHoldMs(8s) 超先行する音声は候補に含めない", () => {
    const queue = buildQueue([
      [0, 200_000],
      [9_000_000, 200_000],
    ]);
    const candidates = queue.collectScheduleCandidates(10, 10, 10, 0);
    expect(candidates.map((c) => c.ptsUs)).toEqual([0]);
  });

  it("trimOverCap は上限超過分を先頭から切り、空になるまで継続する", () => {
    const queue = buildQueue([
      [0, 1_000_000],
      [1_000_000, 1_000_000],
    ]);
    expect(queue.trimOverCap(1_200_000)).toBe(1);
    expect(queue.totalDurationUs()).toBe(1_000_000);
    expect(queue.trimOverCap(0)).toBe(1);
    expect(queue.size()).toBe(0);
  });

  it("headIndex コンパクション境界（256超）を跨ぐ連続 push/collect と dropStaleUpTo で会計が一致する", () => {
    const queue = new AudioPcmQueue();
    const collectedPts: number[] = [];
    for (let i = 0; i < 320; i += 1) {
      queue.push(chunk(i * 20_000, 20_000));
      if (i >= 20) {
        const popped = queue.collectScheduleCandidates(0, 0, 0.02, null);
        for (const item of popped) {
          collectedPts.push(item.ptsUs);
        }
      }
    }
    expect(collectedPts).toHaveLength(300);
    expect(collectedPts[0]).toBe(0);
    expect(collectedPts[299]).toBe(299 * 20_000);
    expect(queue.size()).toBe(20);
    expect(queue.totalDurationUs()).toBe(20 * 20_000);
    expect(queue.peekHead()?.ptsUs).toBe(300 * 20_000);
    expect(queue.tailPtsUs()).toBe(319 * 20_000);
    // 再生地点が十分近い間は O(1) 早期リターンで破棄 0
    expect(queue.dropStaleUpTo(300 * 20_000)).toBe(0);
    expect(queue.size()).toBe(20);
  });

  it("単調増加時は先頭デキュー後も minEndPtsUs が O(1) 追従し、順不同の遅延チャンク到着時は dropStaleUpTo が正確に検知・破棄する", () => {
    const queue = new AudioPcmQueue();
    // 1) 単調増加チャンクを積んで先頭を消費しても、次先頭の終端が正確に stale 境界として機能する
    queue.push(chunk(0, 500_000));
    queue.push(chunk(500_000, 500_000));
    queue.push(chunk(3_000_000, 500_000));
    expect(queue.dropChunksEndingBefore(600_000)).toBe(1); // 0..500ms を消費 → 次先頭は 500..1000ms
    // playback=2_400_000 → staleBoundary=900_000: 次先頭 end=1_000_000 >= 900_000 なので破棄 0
    expect(queue.dropStaleUpTo(2_400_000)).toBe(0);
    // playback=2_600_000 → staleBoundary=1_100_000: 次先頭 end=1_000_000 < 1_100_000 なので破棄 1
    expect(queue.dropStaleUpTo(2_600_000)).toBe(1);
    expect(queue.peekHead()?.ptsUs).toBe(3_000_000);

    // 2) 順不同（末尾に古い stale チャンクが後から到着）でも正確に検知・一括破棄される
    queue.push(chunk(4_000_000, 500_000));
    queue.push(chunk(100_000, 200_000)); // 順不同の遅延チャンク（end=300_000）
    // playback=3_200_000 → staleBoundary=1_700_000: 遅延チャンク(300_000)がトリガし resyncTarget=3_260_000 未満を破棄
    expect(queue.dropStaleUpTo(3_200_000)).toBe(1);
    expect(queue.size()).toBe(2);
    expect(queue.peekHead()?.ptsUs).toBe(3_000_000);
    expect(queue.tailPtsUs()).toBe(4_000_000);
  });

  it("順不同チャンク混入後にコンパクション境界（256超）を跨いでも unorderedUntilIndex が整合し stale 検知が破綻しない", () => {
    const queue = new AudioPcmQueue();
    // 最初に 300 個の単調チャンクを積んだ上で末尾付近（index 290）に順不同チャンクを 1 件混ぜる
    for (let i = 0; i < 290; i += 1) {
      queue.push(chunk((i + 100) * 20_000, 20_000));
    }
    // 順不同チャンク（pts = 500_000, end = 520_000）を混入（unorderedUntilIndex = 291）
    queue.push(chunk(500_000, 20_000));
    for (let i = 290; i < 310; i += 1) {
      queue.push(chunk((i + 100) * 20_000, 20_000));
    }

    // 先頭から 260 個を消費してコンパクション（headIndex=256 超）を発火させる
    // 順不同チャンク（元の index 290）はまだキュー内に残っている
    for (let i = 0; i < 260; i += 1) {
      const popped = queue.collectScheduleCandidates(0, 0, 0.02, null);
      expect(popped).toHaveLength(1);
    }
    expect(queue.size()).toBe(51);
    // コンパクション後も順不同チャンク（end=520_000）が minEndPtsUs として維持されているため、
    // playback=2_500_000（staleBoundary=1_000_000）で stale 検知が発火する
    expect(queue.dropStaleUpTo(2_500_000)).toBe(1);
    expect(queue.size()).toBe(50);
  });
});
