import { describe, expect, it } from "vitest";
import {
  compressedByteLength,
  compressedSpanMs,
  decideLiveIntake,
  type EncodedVideoPacket,
  enforceCatchupBudget,
  firstKeyBoundaryIndex,
  LIVE_GATE_OPEN,
  type LiveGateState,
  liveJumpKeepIndex,
} from "../src/media/pre-decode-policy.js";

function pkt(ptsMs: number, isKeyframe = false): EncodedVideoPacket {
  return {
    streamEpoch: 1,
    ptsUs: ptsMs * 1000,
    isKeyframe,
    payload: new Uint8Array(4),
    byteLength: 1000,
  };
}

// GOP 長が上限を超える実運用（30fps で 2 秒 GOP = 60 フレーム）を想定した列を作る。
function gopChain(startMs: number, frames: number, keyEvery: number): EncodedVideoPacket[] {
  const out: EncodedVideoPacket[] = [];
  for (let i = 0; i < frames; i += 1) {
    out.push(pkt(startMs + i * (1000 / 30), i % keyEvery === 0));
  }
  return out;
}

describe("仕様 04 AC-21 LIVE 総投入深度上限と GOP 安全飽和政策", () => {
  it("深さが上限未満の通常時は受理する", () => {
    const r = decideLiveIntake({
      gate: LIVE_GATE_OPEN,
      backlog: gopChain(0, 3, 2),
      decodeQueueSize: 2,
      limitFrames: 14,
      incoming: pkt(500),
    });
    expect(r.decision).toBe("enqueue");
    expect(r.nextGate.accepting).toBe(true);
  });

  it("上限到達で滞留中に未投入の完全 GOP があれば GOP 破棄先行で受理する", () => {
    const backlog = gopChain(0, 14, 7); // key 境界が内部にある
    const r = decideLiveIntake({
      gate: LIVE_GATE_OPEN,
      backlog,
      decodeQueueSize: 0,
      limitFrames: 14,
      incoming: pkt(500),
    });
    expect(r.decision).toBe("evict_then_enqueue");
    expect(r.nextGate.accepting).toBe(true);
  });

  it("GOP 長 > 上限でキー境界が無い場合は到着を破棄し、ゲートを閉じる", () => {
    const backlog = gopChain(0, 14, 60); // 先頭 key のみ、内部に次 key なし
    const r = decideLiveIntake({
      gate: LIVE_GATE_OPEN,
      backlog,
      decodeQueueSize: 0,
      limitFrames: 14,
      incoming: pkt(500),
    });
    expect(r.decision).toBe("drop");
    expect(r.nextGate.accepting).toBe(false);
  });

  it("ゲート閉鎖中はデルタを継続破棄する", () => {
    const gate: LiveGateState = { accepting: false };
    const r = decideLiveIntake({
      gate,
      backlog: gopChain(0, 14, 60),
      decodeQueueSize: 0,
      limitFrames: 14,
      incoming: pkt(500),
    });
    expect(r.decision).toBe("drop");
    expect(r.nextGate.accepting).toBe(false);
  });

  it("空きが生じた時点のキーフレームで受理を再開しゲートを開く", () => {
    const gate: LiveGateState = { accepting: false };
    const r = decideLiveIntake({
      gate,
      backlog: gopChain(0, 10, 60),
      decodeQueueSize: 0,
      limitFrames: 14,
      incoming: pkt(2000, true),
    });
    expect(r.decision).toBe("enqueue");
    expect(r.nextGate.accepting).toBe(true);
  });

  it("キーフレーム到着でも空きがなければ破棄を続ける", () => {
    const gate: LiveGateState = { accepting: false };
    const r = decideLiveIntake({
      gate,
      backlog: gopChain(0, 14, 60),
      decodeQueueSize: 0,
      limitFrames: 14,
      incoming: pkt(2000, true),
    });
    expect(r.decision).toBe("drop");
    expect(r.nextGate.accepting).toBe(false);
  });
});

describe("仕様 04 AC-13 圧縮層蓄積の GOP 単位破棄と live-jump", () => {
  it("予算超過でもキーフレーム未着の間は破棄しない（待機）", () => {
    const packets = gopChain(0, 50, 60); // 先頭 key のみ
    const r = enforceCatchupBudget(packets, { maxBytes: 10_000, maxDepthMs: 1000 });
    expect(r.dropCount).toBe(0);
  });

  it("次のキーフレーム境界までの先頭 GOP を破棄する", () => {
    const packets = gopChain(0, 30, 10); // key は 0,10,20
    const r = enforceCatchupBudget(packets, { maxBytes: 25_000, maxDepthMs: 1000 });
    expect(r.dropCount).toBe(10);
  });

  it("live-jump は蓄積内最新キーフレームの添字を返し、キーが無ければ -1（全破棄）を返す", () => {
    const packets = gopChain(0, 30, 10);
    expect(liveJumpKeepIndex(packets)).toBe(20);
    const noKeys = gopChain(0, 8, 60).map((p) => ({ ...p, isKeyframe: false }));
    expect(liveJumpKeepIndex(noKeys)).toBe(-1);
  });
});

describe("仕様 04 AC-20 圧縮蓄積の深度・バイト計測", () => {
  it("PTS 深度は先頭から末尾までのミリ秒差、バイトは実 payload 長の実積む", () => {
    const packets = gopChain(0, 30, 10);
    expect(compressedSpanMs(packets)).toBeCloseTo((29 * 1000) / 30, 4);
    expect(compressedByteLength(packets)).toBe(30 * 1000);
  });

  it("単一パケットの深度は 0", () => {
    expect(compressedSpanMs([pkt(0, true)])).toBe(0);
  });
});

describe("pre-decode-policy startIndex > 0 の相対オフセット規約整合性", () => {
  it("先頭に undefined を含む配列でも startIndex 基準で全純粋関数が相対オフセット・深度・予算を正確に計算する", () => {
    const active = gopChain(1000, 30, 10); // 相対 key は 0, 10, 20
    const sparse: (EncodedVideoPacket | undefined)[] = [undefined, undefined, undefined, ...active];
    const startIndex = 3;

    expect(compressedSpanMs(sparse, startIndex)).toBeCloseTo((29 * 1000) / 30, 4);
    expect(firstKeyBoundaryIndex(sparse, startIndex)).toBe(10);
    expect(liveJumpKeepIndex(sparse, startIndex)).toBe(20);
    expect(
      enforceCatchupBudget(sparse, { maxBytes: 25_000, maxDepthMs: 1000 }, startIndex, 30_000)
        .dropCount,
    ).toBe(10);
    expect(
      decideLiveIntake({
        gate: LIVE_GATE_OPEN,
        backlog: sparse,
        backlogStartIndex: startIndex,
        decodeQueueSize: 0,
        limitFrames: 30,
        incoming: pkt(2500),
      }).decision,
    ).toBe("evict_then_enqueue");
  });
});
