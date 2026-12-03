import { describe, expect, it } from "vitest";
import type { EncodedVideoPacket } from "../src/media/pre-decode-policy.js";
import { type PreDecodeFeedPort, PreDecodePacketQueue } from "../src/media/pre-decode-queue.js";

class FakeFeedPort implements PreDecodeFeedPort {
  readonly fed: EncodedVideoPacket[] = [];
  queueSize = 0;

  decodeQueueSize(): number {
    return this.queueSize;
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

describe("仕様 04 AC-21 PreDecodePacketQueue 総投入深度上限と GOP 安全飽和", () => {
  it("live_bound ではデコーダ排出が無い場合、総投入（投入済み+滞留）は上限に収まり超過分は破棄される", () => {
    const port = new FakeFeedPort();
    const queue = new PreDecodePacketQueue(port);
    let dropped = 0;
    for (let i = 0; i < 21; i += 1) {
      const r = queue.enqueue(pkt(i * 33, i === 0), "live_bound", 14);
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
      dropped += queue.enqueue(pkt(i * 33, i === 0), "live_bound", 14).dropped;
    }
    expect(dropped).toBe(1);

    // デコーダが 9 枚排出し空きが生じた。デルタは依然破棄、キーフレームで再開する。
    port.queueSize = 5;
    expect(queue.enqueue(pkt(600), "live_bound", 14).dropped).toBe(1);
    const resumed = queue.enqueue(pkt(633, true), "live_bound", 14);
    expect(resumed.dropped).toBe(0);
    expect(port.fed.at(-1)?.isKeyframe).toBe(true);

    // ゲート再開後はデルタも総投入上限まで受理される。
    let after = 0;
    for (let i = 0; i < 8; i += 1) {
      after += queue.enqueue(pkt(700 + i * 33), "live_bound", 14).dropped;
    }
    expect(port.queueSize + queue.backlogSize()).toBe(14);
    expect(after).toBe(0);
  });

  it("epoch 変更時の reset は滞留とゲートを閉じ、次 epoch のキーフレームから受理を再開する", () => {
    const port = new FakeFeedPort();
    const queue = new PreDecodePacketQueue(port);
    for (let i = 0; i < 15; i += 1) {
      queue.enqueue(pkt(i * 33, i === 0), "live_bound", 14);
    }
    queue.reset();
    expect(queue.backlogSize()).toBe(0);

    port.queueSize = 0;
    const key = pkt(0, true);
    const r = queue.enqueue({ ...key, streamEpoch: 2 }, "live_bound", 14);
    expect(r.dropped).toBe(0);
    expect(port.fed.at(-1)).toMatchObject({ streamEpoch: 2, isKeyframe: true });
  });

  it("passthrough（CATCHUP/BUFFER_HOLD）は総投入上限に拘束されず現状どおり直投入する", () => {
    const port = new FakeFeedPort();
    const queue = new PreDecodePacketQueue(port);
    let dropped = 0;
    for (let i = 0; i < 30; i += 1) {
      dropped += queue.enqueue(pkt(i * 33, i === 0), "passthrough", 14).dropped;
    }
    expect(port.fed.length).toBe(30);
    expect(dropped).toBe(0);
  });
});

describe("仕様 04 AC-21 飽和受理ゲートのモード横断（live_bound ⇄ passthrough）", () => {
  it("live_bound 飽和で閉じたゲートは passthrough でも GOP 安全を保ち、キーフレームで両モード共通に再開する", () => {
    const port = new FakeFeedPort();
    const queue = new PreDecodePacketQueue(port);

    // live_bound を飽和させ、ゲートを閉じる（15 枚目デルタが破棄される）。
    for (let i = 0; i < 15; i += 1) {
      queue.enqueue(pkt(i * 33, i === 0), "live_bound", 14);
    }

    // 同一 epoch のまま CATCHUP（passthrough）へ遷移: 参照を欠く GOP 後続デルタは投入しない。
    expect(queue.enqueue(pkt(500), "passthrough", 14).dropped).toBe(1);
    // キーフレームで受理を再開し、その後のデルタは passthrough では上限非拘束で直投入される。
    expect(queue.enqueue(pkt(533, true), "passthrough", 14).dropped).toBe(0);
    expect(queue.enqueue(pkt(566), "passthrough", 14).dropped).toBe(0);
    expect(port.fed.at(-2)?.isKeyframe).toBe(true);

    // 同一 epoch で LIVE（live_bound）へ復帰: ゲートは既に開いており、正常デルタは誤破棄されない。
    port.queueSize = 5;
    let dropped = 0;
    for (let i = 0; i < 8; i += 1) {
      dropped += queue.enqueue(pkt(600 + i * 33), "live_bound", 14).dropped;
    }
    expect(dropped).toBe(0);
  });
});
