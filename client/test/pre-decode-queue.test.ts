import { describe, expect, it } from "vitest";
import type { EncodedVideoPacket } from "../src/media/pre-decode-policy.js";
import {
  type PreDecodeFeedPort,
  PreDecodePacketQueue,
  type PreDecodePolicy,
} from "../src/media/pre-decode-queue.js";

class FakeFeedPort implements PreDecodeFeedPort {
  readonly fed: EncodedVideoPacket[] = [];
  queueSize = 0;
  slotOccupancy = 0;

  decodeQueueSize(): number {
    return this.queueSize;
  }

  renderSlotOccupancy(): number {
    return this.slotOccupancy;
  }

  feed(packet: EncodedVideoPacket): void {
    this.fed.push(packet);
    this.queueSize += 1;
  }
}

function pkt(ptsMs: number, isKeyframe = false): EncodedVideoPacket {
  return {
    streamEpoch: 1,
    ptsUs: ptsMs * 1000,
    isKeyframe,
    payload: new Uint8Array(4),
    byteLength: 1000,
  };
}

const livePolicy = (limitFrames: number): PreDecodePolicy => ({
  mode: "live_bound",
  limitFrames,
});

function accumulatePolicy(maxDepthMs: number, slotFrames: number): PreDecodePolicy {
  return { mode: "accumulate", maxBytes: 48 * 1024 * 1024, maxDepthMs, slotFrames };
}

describe("仕様 04 AC-21 PreDecodePacketQueue 総投入深度上限と GOP 安全飽和", () => {
  it("live_bound ではデコーダ排出が無い場合、総投入（投入済み+滞留）は上限に収まり超過分は破棄される", () => {
    const port = new FakeFeedPort();
    const queue = new PreDecodePacketQueue(port);
    let dropped = 0;
    for (let i = 0; i < 21; i += 1) {
      const r = queue.enqueue(pkt(i * 33, i === 0), livePolicy(14));
      dropped += r.dropped;
    }
    expect(port.fed.length).toBe(14);
    expect(port.queueSize + queue.backlogSize()).toBeLessThanOrEqual(14);
    expect(dropped).toBe(7);
    expect(port.fed[0]?.isKeyframe).toBe(true);
  });

  it("飽和で受理ゲートが閉じた後も、空きが生じたキーフレームから受理を再開する", () => {
    const port = new FakeFeedPort();
    const queue = new PreDecodePacketQueue(port);
    let dropped = 0;
    for (let i = 0; i < 15; i += 1) {
      dropped += queue.enqueue(pkt(i * 33, i === 0), livePolicy(14)).dropped;
    }
    expect(dropped).toBe(1);

    // デコーダが 9 枚排出し空きが生じた。デルタは依然破棄、キーフレームで再開する。
    port.queueSize = 5;
    expect(queue.enqueue(pkt(600), livePolicy(14)).dropped).toBe(1);
    const resumed = queue.enqueue(pkt(633, true), livePolicy(14));
    expect(resumed.dropped).toBe(0);
    expect(port.fed.at(-1)?.isKeyframe).toBe(true);

    // ゲート再開後はデルタも総投入上限まで受理される。
    let after = 0;
    for (let i = 0; i < 8; i += 1) {
      after += queue.enqueue(pkt(700 + i * 33), livePolicy(14)).dropped;
    }
    expect(port.queueSize + queue.backlogSize()).toBe(14);
    expect(after).toBe(0);
  });

  it("epoch 変更時の reset は滞留とゲートを閉じ、次 epoch のキーフレームから受理を再開する", () => {
    const port = new FakeFeedPort();
    const queue = new PreDecodePacketQueue(port);
    for (let i = 0; i < 15; i += 1) {
      queue.enqueue(pkt(i * 33, i === 0), livePolicy(14));
    }
    queue.reset();
    expect(queue.backlogSize()).toBe(0);

    port.queueSize = 0;
    const key = pkt(0, true);
    const r = queue.enqueue({ ...key, streamEpoch: 2 }, livePolicy(14));
    expect(r.dropped).toBe(0);
    expect(port.fed.at(-1)).toMatchObject({ streamEpoch: 2, isKeyframe: true });
  });
});

describe("仕様 04 AC-20 PreDecodePacketQueue の CATCHUP 圧縮蓄積とスロット空きへの逐次投入", () => {
  const SLOT_FRAMES = 16;
  const TARGET_MS = 2000;
  const GOP_LEN = 7;
  const FRAME_MS = 100;

  it("描画スロットが満杯の間は圧縮層へ目標深度まで蓄積し、超過はキーフレーム境界の GOP 単位でのみ破棄する", () => {
    const port = new FakeFeedPort();
    port.slotOccupancy = SLOT_FRAMES;
    const queue = new PreDecodePacketQueue(port);

    let dropped = 0;
    for (let i = 0; i < 40; i += 1) {
      dropped += queue.enqueue(
        pkt(i * FRAME_MS, i % GOP_LEN === 0),
        accumulatePolicy(TARGET_MS, SLOT_FRAMES),
      ).dropped;
    }

    // スロット満杯 → デコーダ投入は 0。深度は目標を超えず、GOP 境界破棄で目標近傍まで確保される（AC-20 Given）。
    expect(port.fed.length).toBe(0);
    const depthMs = queue.ptsDepthMs();
    expect(depthMs).toBeLessThanOrEqual(TARGET_MS);
    expect(depthMs).toBeGreaterThanOrEqual(TARGET_MS - GOP_LEN * FRAME_MS);
    expect(dropped % GOP_LEN).toBe(0);

    // スロットが空くと滞留からスロット容量まで順次供給され、頭出しは常にキーフレーム境界（参照連鎖の連続性）。
    port.slotOccupancy = 0;
    queue.planFeeds(accumulatePolicy(TARGET_MS, SLOT_FRAMES));
    expect(port.fed.length).toBe(SLOT_FRAMES);
    expect(port.fed[0]?.isKeyframe).toBe(true);
  });

  it("予算超過のキーフレーム未着の間は破棄を待機し、キーフレーム到達時にまとめて GOP 単位で破棄する", () => {
    const port = new FakeFeedPort();
    port.slotOccupancy = SLOT_FRAMES;
    const queue = new PreDecodePacketQueue(port);
    const policy = accumulatePolicy(600, SLOT_FRAMES);

    let dropped = 0;
    for (let i = 0; i < GOP_LEN; i += 1) {
      dropped += queue.enqueue(pkt(i * FRAME_MS, i === 0), policy).dropped;
    }
    expect(dropped).toBe(0);

    // 次キーフレーム到達で予算超過が確定 → 先頭 GOP のみを一括破棄。
    dropped = queue.enqueue(pkt(GOP_LEN * FRAME_MS, true), policy).dropped;
    expect(dropped).toBe(GOP_LEN);

    port.slotOccupancy = 0;
    queue.planFeeds(accumulatePolicy(600, SLOT_FRAMES));
    expect(port.fed[0]?.isKeyframe).toBe(true);
  });
});

describe("仕様 04 AC-21 飽和受理ゲートのモード横断（live_bound ⇄ accumulate）", () => {
  it("live_bound 飽和で閉じたゲートは accumulate でも GOP 安全を保ち、キーフレームで両モード共通に再開する", () => {
    const port = new FakeFeedPort();
    const queue = new PreDecodePacketQueue(port);

    // live_bound を飽和させ、ゲートを閉じる（15 枚目デルタが破棄される）。
    for (let i = 0; i < 15; i += 1) {
      queue.enqueue(pkt(i * 33, i === 0), livePolicy(14));
    }

    // 同一 epoch のまま CATCHUP（accumulate）へ遷移: 参照を欠く GOP 後続デルタは投入しない。
    expect(queue.enqueue(pkt(500), accumulatePolicy(2000, 16)).dropped).toBe(1);
    // キーフレームで受理を再開し、スロット空きがある accumulate では即投入される。
    expect(queue.enqueue(pkt(533, true), accumulatePolicy(2000, 16)).dropped).toBe(0);
    expect(queue.enqueue(pkt(566), accumulatePolicy(2000, 16)).dropped).toBe(0);
    expect(port.fed.at(-2)?.isKeyframe).toBe(true);

    // 同一 epoch で LIVE（live_bound）へ復帰: ゲートは既に開いており、正常デルタは誤破棄されない。
    port.queueSize = 5;
    let dropped = 0;
    for (let i = 0; i < 8; i += 1) {
      dropped += queue.enqueue(pkt(600 + i * 33), livePolicy(14)).dropped;
    }
    expect(dropped).toBe(0);
  });
});
