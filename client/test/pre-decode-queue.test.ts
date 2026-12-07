import {
  calculateClientAccumulateMaxDepthMs,
  calculateVideoFeedDepthLimit,
  evaluateCatchupFlowGate,
  LIVE_FLOW_CONSTANTS,
  STREAM_EPOCH_INITIAL,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import { CatchupVideoQueue } from "../src/media/frame-queues.js";
import type { VideoDecoderFactory, VideoFrameLike } from "../src/media/ports.js";
import type { EncodedVideoPacket } from "../src/media/pre-decode-policy.js";
import {
  type PreDecodeFeedPort,
  PreDecodePacketQueue,
  type PreDecodePolicy,
} from "../src/media/pre-decode-queue.js";
import { VideoDecoderPipeline } from "../src/media/video-decoder-pipeline.js";

class FakeFeedPort implements PreDecodeFeedPort {
  readonly fed: EncodedVideoPacket[] = [];
  queueSize = 0;
  slotOccupancy = 0;
  readyFlag = true;

  decodeQueueSize(): number {
    return this.queueSize;
  }

  renderSlotOccupancy(): number {
    return this.slotOccupancy;
  }

  decoderReady(): boolean {
    return this.readyFlag;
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

const livePolicy = (
  limitFrames: number,
  slotFrames: number = LIVE_FLOW_CONSTANTS.renderSlotMaxFrames,
): PreDecodePolicy => ({
  mode: "live_bound",
  limitFrames,
  slotFrames,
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

describe("仕様 04 AC-29 live_bound の描画スロット満杯投入停止と前方ドリフト滞留保持", () => {
  it("描画スロットが満杯の間はデコード投入を停止し、滞留はデコード前圧縮層に保持される", () => {
    const port = new FakeFeedPort();
    port.slotOccupancy = LIVE_FLOW_CONSTANTS.renderSlotMaxFrames;
    const queue = new PreDecodePacketQueue(port);
    let dropped = 0;
    for (let i = 0; i < 10; i += 1) {
      dropped += queue.enqueue(pkt(i * 33, i === 0), livePolicy(14)).dropped;
    }
    // AC-21 予算（滞留 + in-flight < 14）に未達なので破棄は起きない。
    expect(dropped).toBe(0);
    // スロット満杯 → 投入停止。前方ドリフト滞留は圧縮層に残る。
    expect(port.fed.length).toBe(0);
    expect(queue.backlogSize()).toBe(10);
  });

  it("in-flight のデコーダ未排出出力もスロット満杯判定に計上される（AC-26 完全性）", () => {
    const port = new FakeFeedPort();
    port.slotOccupancy = LIVE_FLOW_CONSTANTS.renderSlotMaxFrames - 1;
    port.queueSize = 1; // 未排出出力 1 件が in-flight
    const queue = new PreDecodePacketQueue(port);
    queue.enqueue(pkt(0, true), livePolicy(14));
    // in-flight 1 + スロット 15 ≥ 16 → 投入停止。
    expect(port.fed.length).toBe(0);
    expect(queue.backlogSize()).toBe(1);
  });

  it("スロットに空きが生じると圧縮層から投入が再開する", () => {
    const port = new FakeFeedPort();
    port.slotOccupancy = LIVE_FLOW_CONSTANTS.renderSlotMaxFrames;
    const queue = new PreDecodePacketQueue(port);
    queue.enqueue(pkt(0, true), livePolicy(14));
    queue.enqueue(pkt(33), livePolicy(14));
    expect(port.fed.length).toBe(0);
    port.slotOccupancy = 10; // 描画排水でスロットが空く
    queue.planFeeds(livePolicy(14));
    // in-flight は投入予算（14）に未達なので 2 件とも投入される。
    expect(port.fed.length).toBe(2);
    expect(queue.backlogSize()).toBe(0);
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

describe("仕様 04 AC-23 窓分離による CATCHUP 平衡状態の無損失維持", () => {
  const FRAME_MS = 50; // 20fps 合成ストリーム
  const GOP_FRAMES = 40; // 2 秒 GOP
  const TARGET_MS = 10_000; // 供給窓（正常リンクの実効ウィンドウ = targetBufferMs）
  const BACKLOG_MS = 25_000; // target < B ≤ max(2×target, 30s) の時間シフト領域
  const RUN_MS = 60_000;
  const TICK_MS = 100;
  const FEEDBACK_MS = 250; // フィードバック報告間隔（進捗 EWMA 最小窓と同じ）

  interface EquilibriumResult {
    dropped: number;
    depthSamples: number[];
    renderedPtsMs: number[];
  }

  /** 生成 1.0x・再生 1.0x の 60 秒平衡運転を再現する。供給ゲートはサーバー実装と同一の
   *  evaluateCatchupFlowGate（基準=最新報告確認 PTS、窓=実効ウィンドウ）で評価する。 */
  function runCatchupEquilibrium(maxDepthMs: number): EquilibriumResult {
    const port = new FakeFeedPort();
    const queue = new PreDecodePacketQueue(port);
    const policy: PreDecodePolicy = {
      mode: "accumulate",
      maxBytes: 48 * 1024 * 1024,
      maxDepthMs,
      slotFrames: 16,
    };
    const packetAt = (ptsMs: number) => pkt(ptsMs, ptsMs % (GOP_FRAMES * FRAME_MS) === 0);

    let dropped = 0;
    const depthSamples: number[] = [];
    const renderedPtsMs: number[] = [];
    let nextGenPtsMs = 0;
    let reportedConfirmedMs = 0; // 再接続の再開アンカー（確認 PTS 既知）を模す
    let reportedBufferedMs = 0;
    let lastReportMs = -FEEDBACK_MS;

    for (let t = 0; t <= RUN_MS; t += TICK_MS) {
      // 描画: pts ≤ t の送出済みフレームを 1.0x で消費する。
      while (
        renderedPtsMs.length < port.fed.length &&
        (port.fed[renderedPtsMs.length]?.ptsUs ?? Number.POSITIVE_INFINITY) <= t * 1000
      ) {
        const p = port.fed[renderedPtsMs.length] as { ptsUs: number };
        renderedPtsMs.push(p.ptsUs / 1000);
      }
      const unrenderedFedFrames = Math.max(0, port.fed.length - renderedPtsMs.length);
      port.queueSize = 0; // デコーダは即時通過を仮定（パケット蓄積は pre-decode に集中）
      port.slotOccupancy = Math.min(16, unrenderedFedFrames);

      // フィードバック: FEEDBACK_MS 間隔で実測値を報告する（ゲートが見るのは最新報告値）。
      if (t - lastReportMs >= FEEDBACK_MS) {
        lastReportMs = t;
        reportedConfirmedMs = renderedPtsMs[renderedPtsMs.length - 1] ?? 0;
        reportedBufferedMs = queue.ptsDepthMs() + unrenderedFedFrames * FRAME_MS;
      }

      // 供給: 生成は 1.0x で継続（時刻 t までに BACKLOG_MS + t まで生成済み）。
      const generatedUntilMs = BACKLOG_MS + t;
      for (let sent = 0; sent < 16 && nextGenPtsMs < generatedUntilMs; sent += 1) {
        const allowed = evaluateCatchupFlowGate({
          entryPtsUs: BigInt(nextGenPtsMs * 1000),
          anchorPtsUs: BigInt(reportedConfirmedMs * 1000),
          clientBufferedMs: reportedBufferedMs,
          effectiveWindowMs: TARGET_MS,
        });
        if (!allowed) break;
        dropped += queue.enqueue(packetAt(nextGenPtsMs), policy).dropped;
        nextGenPtsMs += FRAME_MS;
      }

      if (t >= RUN_MS - 30_000 && t % 1_000 === 0) depthSamples.push(queue.ptsDepthMs());
    }
    return { dropped, depthSamples, renderedPtsMs };
  }

  it("供給と再生を 1.0x で 60 秒継続すると、蓄積深度は実効ウィンドウの [85%,100%] に収まり、予算超過 GOP 破棄は 0 件で全フレームが連続描画される", () => {
    const result = runCatchupEquilibrium(calculateClientAccumulateMaxDepthMs(TARGET_MS));

    expect(result.dropped).toBe(0);
    expect(result.depthSamples.length).toBeGreaterThanOrEqual(25);
    for (const depth of result.depthSamples) {
      expect(depth).toBeGreaterThanOrEqual(Math.floor(TARGET_MS * 0.85));
      expect(depth).toBeLessThanOrEqual(TARGET_MS);
    }

    // 無損失: 0〜RUN_MS の全フレームが間隙なく生成順に描画される。
    const expectedCount = RUN_MS / FRAME_MS + 1;
    expect(result.renderedPtsMs.length).toBe(expectedCount);
    for (let i = 0; i < result.renderedPtsMs.length; i += 1) {
      expect(result.renderedPtsMs[i]).toBe(i * FRAME_MS);
    }
  });

  it("供給窓超・破棄窓内の backlog では分離語義は GOP 破棄 0、供給窓=破棄窓の同値結合物語は先頭 GOP を落とす", () => {
    const separated: PreDecodePolicy = {
      mode: "accumulate",
      maxBytes: 48 * 1024 * 1024,
      maxDepthMs: calculateClientAccumulateMaxDepthMs(TARGET_MS),
      slotFrames: 16,
    };
    const collided: PreDecodePolicy = { ...separated, maxDepthMs: TARGET_MS };

    // 実効ウィンドウ超・破棄窓内（12 秒）の backlog を同一内容で流し込む。
    const backlogFrames = Math.floor((TARGET_MS + FRAME_MS * 40) / FRAME_MS);

    const port = new FakeFeedPort();
    port.slotOccupancy = 16; // デコード済み枠が満杯: pre-decode へのみ蓄積する
    const queue = new PreDecodePacketQueue(port);
    let droppedSeparated = 0;
    for (let i = 0; i < backlogFrames; i += 1) {
      droppedSeparated += queue.enqueue(pkt(i * FRAME_MS, i % GOP_FRAMES === 0), separated).dropped;
    }
    expect(droppedSeparated).toBe(0);
    expect(queue.ptsDepthMs()).toBeGreaterThan(TARGET_MS);

    const freshPort = new FakeFeedPort();
    freshPort.slotOccupancy = 16; // 同一条件: pre-decode へのみ蓄積する
    const fresh = new PreDecodePacketQueue(freshPort);
    let droppedCollided = 0;
    for (let i = 0; i < backlogFrames; i += 1) {
      droppedCollided += fresh.enqueue(pkt(i * FRAME_MS, i % GOP_FRAMES === 0), collided).dropped;
    }
    expect(droppedCollided).toBeGreaterThanOrEqual(GOP_FRAMES);
  });
});

// WebCodecs の順序仕様を模した fake: decode job は完了時に出力を生成し（decodeQueueSize は
// 即座に減る）、onOutput コールバックによる delivery は後続タスクで走る（テストでは
// deliverNext() の明示呼び出しで模倣）。生成〜delivery の間、フレームはどちらの計数にも現れない。
class AsyncDeliveryFakeFactory implements VideoDecoderFactory {
  private produced: VideoFrameLike[] = [];
  private callbacks: { readonly onOutput: (frame: VideoFrameLike) => void } | null = null;

  async isConfigSupported(_config: unknown): Promise<boolean> {
    return true;
  }

  create(callbacks: {
    readonly onOutput: (frame: VideoFrameLike) => void;
    readonly onError: (error: Error) => void;
  }) {
    this.callbacks = callbacks;
    let closed = false;
    return {
      get state() {
        return closed ? "closed" : "configured";
      },
      // 高速デコーダ（実測 decodeQueueSize≈0 と同様に、job は即完了してキューに残らない）
      get decodeQueueSize() {
        return 0;
      },
      configure: () => {},
      decode: (_payload: Uint8Array, timestampUs: number, _isKeyframe: boolean) => {
        this.produced.push({
          timestamp: timestampUs,
          codedWidth: 4,
          codedHeight: 4,
          duration: 33_333,
          close: () => {},
        } as unknown as VideoFrameLike);
      },
      close: () => {
        closed = true;
        this.produced = [];
      },
    };
  }

  deliverNext(): boolean {
    const head = this.produced.shift();
    if (head === undefined || this.callbacks === null) {
      return false;
    }
    this.callbacks.onOutput(head);
    return true;
  }

  get producedCount(): number {
    return this.produced.length;
  }
}

const fakeAvccConfig = new Uint8Array([0x01, 0x42, 0x00, 0x1f, 0xfc, 0xe1, 0x00]);

describe("仕様 04 AC-26 総投入深度の実測完全性（未排出出力を含む）", () => {
  it("getDecodeQueueSize は生成済み・未 delivery の出力数を投入ゲートへ報告する", async () => {
    const factory = new AsyncDeliveryFakeFactory();
    const pipeline = new VideoDecoderPipeline(
      { onFrame: () => {}, onDecoderError: () => {}, onNeedsReset: () => {} },
      { decoderFactory: factory },
    );
    expect(await pipeline.configure(fakeAvccConfig, 1)).toBe(true);
    pipeline.decode(new Uint8Array(4), 0, true, 1);
    pipeline.decode(new Uint8Array(4), 33_333, false, 1);
    // デコードキューは空（job 完了・出力生成済み）だが delivery は未実施。
    expect(factory.producedCount).toBe(2);
    expect(pipeline.getDecodeQueueSize()).toBe(2);
  });

  it("CATCHUP 投入は描画スロット容量を超えず、push 超過による先頭 eviction が発生しない", async () => {
    const factory = new AsyncDeliveryFakeFactory();
    const slot = new CatchupVideoQueue(16);
    const pipeline = new VideoDecoderPipeline(
      {
        onFrame: (frame, streamEpoch, isKeyframe) => {
          slot.push({
            streamEpoch,
            ptsUs: frame.timestamp,
            isKeyframe,
            frame,
            receivedAtMs: 0,
          });
        },
        onDecoderError: () => {},
        onNeedsReset: () => {},
      },
      { decoderFactory: factory },
    );
    await pipeline.configure(fakeAvccConfig, 1);
    const preQueue = new PreDecodePacketQueue({
      decodeQueueSize: () => pipeline.getDecodeQueueSize(),
      renderSlotOccupancy: () => slot.getMetrics().count,
      decoderReady: () => pipeline.isReadyToDecode(),
      feed: (packet) => pipeline.decode(packet.payload, packet.ptsUs, packet.isKeyframe, 1),
    });
    const policy = accumulatePolicy(30_000, 16);
    // H.264 デコーダの出力パイプライン（GOP 並べ替え）を模し、生成された出力は
    // 約 5 本分の遅延後に delivery される（実測 decodeQueueSize≈0・slot 満杯・evict 持続と整合）。
    const PIPELINE_DEPTH = 5;
    let evictions = 0;
    for (let i = 0; i < 40; i += 1) {
      preQueue.enqueue(pkt(i * 33, i === 0), policy);
      if (i > PIPELINE_DEPTH) {
        factory.deliverNext();
      }
      evictions += slot.consumeEvictions().count;
    }
    expect(slot.getMetrics().count).toBeLessThanOrEqual(16);
    expect(evictions).toBe(0);
  });
});

describe("仕様 04 AC-21 総投入深度上限拡大でもデコーダ同時投入数は浅く維持", () => {
  it("Spec 04 AC-21: coverage 拡大後の limitFrames（30fps 91 枚）でも inFlight + 描画スロット占有率 ≥ 16 で投入を止め、超過分は事前デコード層に滞留する", () => {
    const port = new FakeFeedPort();
    const queue = new PreDecodePacketQueue(port);
    const policy = livePolicy(calculateVideoFeedDepthLimit(30));
    expect(calculateVideoFeedDepthLimit(30)).toBe(91);
    for (let i = 0; i < 40; i += 1) {
      queue.enqueue(pkt(i * 33), policy);
    }
    // 追加要件 3（Spec 04 §2.1）: 拡大は事前デコード圧縮層にのみ影響し、デコーダ同時投入数
    // （inFlight + renderSlotOccupancy）は renderSlotMaxFrames（16）以下で従来どおり浅い。
    expect(port.fed).toHaveLength(LIVE_FLOW_CONSTANTS.renderSlotMaxFrames);
    expect(port.queueSize).toBe(LIVE_FLOW_CONSTANTS.renderSlotMaxFrames);
    expect(queue.backlogSize()).toBe(40 - LIVE_FLOW_CONSTANTS.renderSlotMaxFrames);
  });
});

describe("仕様 04 AC-33 デコーダ未構成時の到着パケットは保持し構成完了後に順序通り投入する", () => {
  it("Spec 04 AC-33: configure() 保留窓に到着したキーフレームは破棄されずに保持され、構成完了後は到着順序（キーフレーム先頭）でデコーダに投入される", async () => {
    // 遅延 isConfigSupported で実ブラウザの configure() 未完了窓を再現する（Spec 04 AC-33）。
    const probeHolder: { resolve: ((value: boolean) => void) | undefined } = { resolve: undefined };
    const fedPts: number[] = [];
    const factory: VideoDecoderFactory = {
      isConfigSupported: () =>
        new Promise<boolean>((resolve) => {
          probeHolder.resolve = resolve;
        }),
      create: () => ({
        get state() {
          return "configured" as const;
        },
        get decodeQueueSize() {
          return 0;
        },
        configure: () => {},
        decode: (_payload: Uint8Array, ptsUs: number) => {
          fedPts.push(ptsUs);
        },
        close: () => {},
      }),
    };
    const pipeline = new VideoDecoderPipeline(
      { onFrame: () => {}, onDecoderError: () => {}, onNeedsReset: () => {} },
      { decoderFactory: factory },
    );
    const queue = new PreDecodePacketQueue({
      decodeQueueSize: () => pipeline.getDecodeQueueSize(),
      renderSlotOccupancy: () => 0,
      decoderReady: () => pipeline.isReadyToDecode(),
      feed: (packet) =>
        pipeline.decode(packet.payload, packet.ptsUs, packet.isKeyframe, packet.streamEpoch),
    });
    const configBytes = new Uint8Array([0x01, 0x64, 0x00, 0x28, 0xff, 0xe1, 0x00, 0x04]);
    void pipeline.configure(configBytes, STREAM_EPOCH_INITIAL);

    // RING バースト先頭のキーフレーム到着（configure() はまだプローブ保留）
    queue.enqueue(pkt(1000, true), livePolicy(calculateVideoFeedDepthLimit(30)));
    expect(fedPts, "configure 保留中にキーフレームをデコーダへ投入してはならない").toEqual([]);
    expect(
      queue.backlogSize(),
      "デコーダ未構成のキーフレームはバックログに保持されなければならない",
    ).toBe(1);

    // 構成完了後の後続到着で再計画され、キーフレーム先頭の到着順序で全投入される
    probeHolder.resolve?.(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    queue.enqueue(pkt(1033), livePolicy(calculateVideoFeedDepthLimit(30)));
    expect(fedPts).toEqual([1_000_000, 1_033_000]);
  });
});

describe("PreDecodePacketQueue headIndex コンパクション境界の整合性", () => {
  it("COMPACT_MIN_HEAD_INDEX(256) を跨ぐ連続投入・デキュー・予算破棄・liveJump で深度・順序・ドロップ数が一致する", () => {
    const port = new FakeFeedPort();
    port.slotOccupancy = 16;
    const queue = new PreDecodePacketQueue(port);
    const policy = accumulatePolicy(50_000, 16);

    // 320 フレームを蓄積しつつ途中から順次排出して headIndex > 256 のコンパクション境界を跨ぐ
    for (let i = 0; i < 320; i += 1) {
      queue.enqueue(pkt(i * 33, i % 30 === 0), policy);
      if (i >= 40) {
        port.slotOccupancy = 15;
        port.queueSize = 0;
        queue.planFeeds(policy);
        port.slotOccupancy = 16;
      }
    }

    expect(port.fed.length).toBe(280);
    expect(queue.backlogSize()).toBe(40);
    expect(port.fed[0]?.ptsUs).toBe(0);
    expect(port.fed[279]?.ptsUs).toBe(279 * 33 * 1000);
    expect(queue.ptsDepthMs()).toBe(Math.round((319 - 280) * 33));

    // liveJump は残余の最新キーフレーム（index 300）以降のみを残す
    const jump = queue.liveJump();
    expect(jump.jumpTargetPtsUs).toBe(300 * 33 * 1000);
    expect(jump.dropped).toBe(20);
    expect(queue.backlogSize()).toBe(20);
  });

  it("headIndex > 0 の状態でも maxBytes 予算超過による GOP 破棄と増分 totalBytes 管理が正確に動作する", () => {
    const port = new FakeFeedPort();
    port.slotOccupancy = 16;
    const queue = new PreDecodePacketQueue(port);
    // 1 パケット = 1,000B。maxBytes = 10,000B（10 パケット相当）、GOP 長 = 5。
    const byteBoundedPolicy: PreDecodePolicy = {
      mode: "accumulate",
      maxBytes: 10_000,
      maxDepthMs: 60_000,
      slotFrames: 16,
    };

    // 先頭 5 フレームを投入して 3 フレームだけ排出し headIndex = 3 を作る
    for (let i = 0; i < 5; i += 1) {
      queue.enqueue(pkt(i * 33, i === 0), byteBoundedPolicy);
    }
    port.slotOccupancy = 13;
    queue.planFeeds(byteBoundedPolicy);
    port.slotOccupancy = 16;
    expect(queue.backlogSize()).toBe(2); // 残余 2,000B

    // さらに 2 GOP（10 フレーム = 10,000B）を追加 → 合計 12,000B > 10,000B となり先頭残余 GOP(2 枚)が破棄される
    let totalDropped = 0;
    for (let i = 5; i < 15; i += 1) {
      totalDropped += queue.enqueue(pkt(i * 33, i % 5 === 0), byteBoundedPolicy).dropped;
    }
    expect(totalDropped).toBe(2);
    expect(queue.backlogSize()).toBe(10); // 10,000B ちょうどに収まる
  });
});
